#!/usr/bin/env python3
# Copyright (C) 2026 Mcrai Laydam
# SPDX-License-Identifier: GPL-2.0-or-later
"""Miracast (Wi-Fi Display) source: Wi-Fi Direct link, RTSP control, H.264 stream.

Prints one JSON object per line on stdout: {"state": ..., "message": ...}.
"""

import argparse
import json
import os
import random
import re
import shutil
import signal
import socket
import subprocess
import sys

import gi

gi.require_version('Gst', '1.0')
gi.require_version('GstVideo', '1.0')
gi.require_version('NM', '1.0')
from gi.repository import Gio, GLib, Gst, GstVideo, NM  # noqa: E402

RTSP_PORT = 7236
KEEPALIVE_S = 25
P2P_TIMEOUT_S = 90
RTSP_TIMEOUT_S = 60
# Device info: WFD source, session available, control port 7236, 200 Mbit/s.
WFD_IES = bytes([0x00, 0x00, 0x06, 0x00, 0x90, 0x1c, 0x44, 0x00, 0xc8])

# (width, height, fps) for each bit of the CEA and VESA tables.
CEA = [(640, 480, 60), (720, 480, 60), None, (720, 576, 50), None,
       (1280, 720, 30), (1280, 720, 60), (1920, 1080, 30), (1920, 1080, 60), None,
       (1280, 720, 25), (1280, 720, 50), (1920, 1080, 25), (1920, 1080, 50), None,
       (1280, 720, 24), (1920, 1080, 24)]
VESA = [(800, 600, 30), (800, 600, 60), (1024, 768, 30), (1024, 768, 60),
        (1152, 864, 30), (1152, 864, 60), (1280, 768, 30), (1280, 768, 60),
        (1280, 800, 30), (1280, 800, 60), (1360, 768, 30), (1360, 768, 60),
        (1366, 768, 30), (1366, 768, 60), (1280, 1024, 30), (1280, 1024, 60),
        (1400, 1050, 30), (1400, 1050, 60), (1440, 900, 30), (1440, 900, 60),
        (1600, 900, 30), (1600, 900, 60), (1600, 1200, 30), (1600, 1200, 60),
        (1680, 1024, 30), (1680, 1024, 60), (1680, 1050, 30), (1680, 1050, 60),
        (1920, 1200, 30)]
# Highest pixel rate (pixels/s) allowed by each H.264 level flag.
LEVEL_MAX_RATE = {0x01: 1280 * 720 * 30, 0x02: 1280 * 1024 * 42,
                  0x04: 2048 * 1024 * 30, 0x08: 2048 * 1024 * 30,
                  0x10: 2048 * 1080 * 60}
PROFILE_CBP = 0x01
PROFILE_CHP = 0x02

M3_PARAMS = ['wfd_client_rtp_ports', 'wfd_audio_codecs', 'wfd_video_formats',
             'wfd_idr_request_capability']


def emit(state, message='', **extra):
    print(json.dumps({'state': state, 'message': message, **extra}), flush=True)


def log(text):
    print(text, file=sys.stderr, flush=True)


class WfdError(Exception):
    pass


def parse_params(body):
    params = {}
    for line in body.splitlines():
        key, sep, value = line.partition(':')
        if sep:
            params[key.strip()] = value.strip()
    return params


def pick_video(formats, wanted_height, wanted_fps):
    """Return (profile, level, table, bit, width, height, fps) for the sink."""
    return (_pick_video(formats, wanted_height, wanted_fps)
            or _pick_video(formats, wanted_height, 60)
            or (PROFILE_CBP, 0x01, 'cea', 0, 640, 480, 60))


def _pick_video(formats, wanted_height, wanted_fps):
    _native, _pref, codecs = formats.split(' ', 2)
    candidates = []
    for desc in codecs.split(','):
        tokens = desc.split()
        if len(tokens) < 9:
            continue
        profile, level = int(tokens[0], 16), int(tokens[1], 16)
        if not profile & PROFILE_CBP:
            continue
        for table_name, table, sup in (('cea', CEA, int(tokens[2], 16)),
                                       ('vesa', VESA, int(tokens[3], 16))):
            for bit, mode in enumerate(table):
                if mode is None or not sup & (1 << bit):
                    continue
                width, height, fps = mode
                if height > wanted_height or fps > wanted_fps:
                    continue
                if width * height * fps > LEVEL_MAX_RATE.get(level, 0):
                    continue
                if table_name == 'vesa' and width * 9 != height * 16:
                    continue
                candidates.append((width * height, fps, table_name == 'cea',
                                   (PROFILE_CBP, level, table_name, bit,
                                    width, height, fps)))
    return max(candidates)[3] if candidates else None


def video_descriptor(profile, level, table, bit):
    cea = 1 << bit if table == 'cea' else 0
    vesa = 1 << bit if table == 'vesa' else 0
    return (f'00 00 {profile:02X} {level:02X} {cea:08X} {vesa:08X} '
            '00000000 00 0000 0000 00 none none')


def pactl(*args):
    try:
        return subprocess.run(['pactl', *args], capture_output=True, text=True,
                              timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ''


class AudioRoute:
    """Selects the sound captured for the TV and, in "tv" mode, mutes the PC.

    In "tv" mode a null sink becomes the default output, so applications play into
    it and only the TV hears them; the previous output is restored on exit.
    """

    SINK = 'wireless_display'

    def __init__(self, mode):
        self.mode = mode
        self._module = None
        self._previous = None

    @classmethod
    def cleanup_stale(cls):
        for line in pactl('list', 'short', 'modules').splitlines():
            fields = line.split('\t')
            if len(fields) > 2 and f'sink_name={cls.SINK}' in fields[2]:
                pactl('unload-module', fields[0])

    def start(self):
        if not shutil.which('pactl'):
            return None
        self.cleanup_stale()
        previous = pactl('get-default-sink')
        if self.mode != 'tv':
            return f'{previous}.monitor' if previous else None
        module = pactl('load-module', 'module-null-sink', f'sink_name={self.SINK}',
                       'sink_properties=device.description=Miracast')
        if not module.isdigit():
            log('audio: null sink unavailable, sound stays on the PC too')
            return f'{previous}.monitor' if previous else None
        self._module, self._previous = module, previous
        pactl('set-default-sink', self.SINK)
        self._move_inputs(self.SINK)
        return f'{self.SINK}.monitor'

    @staticmethod
    def _move_inputs(sink):
        for line in pactl('list', 'short', 'sink-inputs').splitlines():
            pactl('move-sink-input', line.split('\t')[0], sink)

    def restore(self):
        if not self._module:
            return
        if self._previous:
            pactl('set-default-sink', self._previous)
            self._move_inputs(self._previous)
        pactl('unload-module', self._module)
        self._module = None


def connector_at(bus, x, y):
    """Connector name of the Wayland logical monitor whose origin is (x, y)."""
    reply = bus.call_sync('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
                          'org.gnome.Mutter.DisplayConfig', 'GetCurrentState',
                          None, None, 0, -1, None)
    for lx, ly, _scale, _transform, _primary, monitors, _props in reply.unpack()[2]:
        if (lx, ly) == (x, y) and monitors:
            return monitors[0][0]
    return ''


class MutterScreenCast:
    """Wayland capture through org.gnome.Mutter.ScreenCast (monitor, window or virtual)."""

    def __init__(self, args):
        bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        self._bus = bus
        reply = bus.call_sync('org.gnome.Mutter.ScreenCast', '/org/gnome/Mutter/ScreenCast',
                              'org.gnome.Mutter.ScreenCast', 'CreateSession',
                              GLib.Variant('(a{sv})', ({},)), None, 0, -1, None)
        self._session = reply.unpack()[0]
        props = {'cursor-mode': GLib.Variant('u', 1 if args.show_pointer else 0)}
        if args.virtual:
            method, params = 'RecordVirtual', GLib.Variant('(a{sv})', (props,))
        elif args.window_id:
            props['window-id'] = GLib.Variant('t', args.window_id)
            method, params = 'RecordWindow', GLib.Variant('(a{sv})', (props,))
        else:
            connector = connector_at(bus, *args.region[:2]) if args.region else ''
            method, params = 'RecordMonitor', GLib.Variant('(sa{sv})', (connector, props))
        reply = bus.call_sync('org.gnome.Mutter.ScreenCast', self._session,
                              'org.gnome.Mutter.ScreenCast.Session', method,
                              params, None, 0, -1, None)
        stream = reply.unpack()[0]
        self.node_id = None
        loop = GLib.MainLoop()

        def on_added(_c, _s, _p, _i, _sig, params):
            self.node_id = params.unpack()[0]
            loop.quit()

        sub = bus.signal_subscribe('org.gnome.Mutter.ScreenCast',
                                   'org.gnome.Mutter.ScreenCast.Stream',
                                   'PipeWireStreamAdded', stream, None, 0, on_added)
        bus.call_sync('org.gnome.Mutter.ScreenCast', self._session,
                      'org.gnome.Mutter.ScreenCast.Session', 'Start',
                      None, None, 0, -1, None)
        GLib.timeout_add_seconds(5, loop.quit)
        loop.run()
        bus.signal_unsubscribe(sub)
        if self.node_id is None:
            raise WfdError("La capture d'écran Wayland n'a pas démarré")

    def stop(self):
        try:
            self._bus.call_sync('org.gnome.Mutter.ScreenCast', self._session,
                                'org.gnome.Mutter.ScreenCast.Session', 'Stop',
                                None, None, 0, -1, None)
        except GLib.Error:
            pass


class Streamer:
    def __init__(self, args, host, port, video, audio):
        _profile, _level, _table, _bit, width, height, fps = video
        self.width, self.height, self.fps = width, height, fps
        self._screencast = None
        gop = fps * (10 if args.idr_capable else 2)
        if os.environ.get('XDG_SESSION_TYPE') == 'wayland':
            self._screencast = MutterScreenCast(args)
            source = (f'pipewiresrc path={self._screencast.node_id} do-timestamp=true '
                      'always-copy=true')
        else:
            source = self._x11_source(args)
        encoder = self._encoder(args, gop)
        desc = (
            f'{source} ! queue max-size-buffers=1 leaky=downstream ! '
            'videoconvert n-threads=4 ! videoscale method=lanczos add-borders=true n-threads=4 ! '
            'videorate ! '
            f'video/x-raw,format=I420,width={width},height={height},'
            f'framerate={fps}/1,pixel-aspect-ratio=1/1,colorimetry=bt709 ! '
            f'queue max-size-buffers=1 leaky=downstream ! {encoder} name=enc ! '
            'h264parse config-interval=-1 ! '
            'video/x-h264,stream-format=byte-stream,alignment=au,'
            'profile=constrained-baseline ! '
            'queue max-size-time=500000000 ! mux.sink_4113 '
            'mpegtsmux name=mux alignment=7 ! '
            'rtpmp2tpay ssrc=1 perfect-rtptime=false timestamp-offset=0 seqnum-offset=0 ! '
            f'udpsink host={host} port={port} sync=false async=false'
        )
        if audio:
            desc += (
                f' pulsesrc device={audio} do-timestamp=true ! '
                'audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! '
                'avenc_aac ! audio/mpeg,mpegversion=4,rate=48000,channels=2 ! '
                'queue max-size-time=500000000 ! mux.sink_4352'
            )
        log(f'pipeline: {desc}')
        self.pipeline = Gst.parse_launch(desc)
        self.encoder = self.pipeline.get_by_name('enc')
        self.on_error = None
        bus = self.pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect('message::error', self._on_error)

    @staticmethod
    def _x11_source(args):
        pointer = 'true' if args.show_pointer else 'false'
        source = f'ximagesrc use-damage=false show-pointer={pointer}'
        if args.virtual:
            raise WfdError('Le mode Étendre demande une session Wayland '
                           'ou un second écran branché (adaptateur HDMI)')
        if args.window_xid:
            return f'{source} xid={args.window_xid.split()[0]}'
        if args.region:
            x, y, width, height = args.region
            return (f'{source} startx={x} starty={y} '
                    f'endx={x + width - 1} endy={y + height - 1}')
        return source

    @staticmethod
    def _encoder(args, gop):
        kbps = args.bitrate
        choice = args.encoder
        if choice == 'auto':
            choice = next((name for name, element in (('x264', 'x264enc'),
                                                      ('openh264', 'openh264enc'))
                           if Gst.ElementFactory.find(element)), None)
        if choice == 'nvh264':
            return (f'nvh264enc preset=low-latency-hq rc-mode=cbr-ld-hq bitrate={kbps} '
                    f'gop-size={gop} bframes=0 zerolatency=true aud=false')
        if choice == 'openh264':
            return (f'openh264enc usage-type=screen rate-control=bitrate '
                    f'bitrate={kbps * 1000} gop-size={gop} complexity=0 '
                    'slice-mode=n-slices num-slices=1 enable-frame-skip=false')
        if choice == 'x264':
            return (f'x264enc pass=cbr tune=zerolatency speed-preset=superfast '
                    f'bitrate={kbps} vbv-buf-capacity=150 key-int-max={gop} '
                    'bframes=0 b-adapt=false cabac=false dct8x8=false ref=1 '
                    'rc-lookahead=0 sync-lookahead=0 threads=0 sliced-threads=true '
                    'insert-vui=true')
        raise WfdError('Aucun encodeur H.264 (installez gstreamer1.0-plugins-ugly)')

    def _on_error(self, _bus, message):
        error, debug = message.parse_error()
        log(f'gstreamer: {error.message} ({debug})')
        if self.on_error:
            self.on_error(error.message)

    def play(self):
        self.pipeline.set_state(Gst.State.PLAYING)

    def pause(self):
        self.pipeline.set_state(Gst.State.PAUSED)

    def force_keyframe(self):
        event = GstVideo.video_event_new_upstream_force_key_unit(Gst.CLOCK_TIME_NONE, True, 0)
        self.encoder.get_static_pad('src').send_event(event)

    def stop(self):
        self.pipeline.set_state(Gst.State.NULL)
        self.pipeline.get_bus().remove_signal_watch()
        if self._screencast:
            self._screencast.stop()


class RtspSession:
    """WFD session (M1 to M7, keep-alive) with one sink over TCP."""

    def __init__(self, source, conn, peer_ip):
        self.source = source
        self.conn = conn
        self.peer_ip = peer_ip
        self.local_ip = conn.getsockname()[0]
        self.buffer = b''
        self.cseq = 0
        self.pending = {}
        self.session_id = str(random.randint(10000000, 99999999))
        self.rtp_port = None
        self.video = None
        self.audio = None
        self.streamer = None
        self.keepalive_id = 0
        self.watch_id = GLib.io_add_watch(conn.fileno(), GLib.PRIORITY_DEFAULT,
                                          GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR,
                                          self._on_io)
        GLib.timeout_add(500, self._send_m1)

    # Transport

    def _send(self, start_line, headers, body=''):
        data = body.encode()
        lines = [start_line] + [f'{k}: {v}' for k, v in headers.items()]
        if data:
            lines += ['Content-Type: text/parameters', f'Content-Length: {len(data)}']
        raw = ('\r\n'.join(lines) + '\r\n\r\n').encode() + data
        log('>> ' + raw.decode(errors='replace').replace('\r\n', '\n   '))
        try:
            self.conn.sendall(raw)
        except OSError as error:
            self.source.fail(f'Connexion RTSP perdue: {error}')

    def request(self, method, url, tag, body='', session=False):
        self.cseq += 1
        headers = {'CSeq': self.cseq}
        if session:
            headers['Session'] = self.session_id
        if method == 'OPTIONS':
            headers['Require'] = 'org.wfa.wfd1.0'
        self.pending[str(self.cseq)] = tag
        self._send(f'{method} {url} RTSP/1.0', headers, body)

    def reply(self, cseq, status='200 OK', extra=None):
        headers = {'CSeq': cseq}
        headers.update(extra or {})
        self._send(f'RTSP/1.0 {status}', headers)

    def _on_io(self, _fd, condition):
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            self.source.fail("L'écran a fermé la connexion")
            return False
        try:
            chunk = self.conn.recv(65536)
        except OSError:
            chunk = b''
        if not chunk:
            self.source.fail("L'écran a fermé la connexion")
            return False
        self.buffer += chunk
        while self._parse_one():
            pass
        return True

    def _parse_one(self):
        head, sep, rest = self.buffer.partition(b'\r\n\r\n')
        if not sep:
            return False
        lines = head.decode(errors='replace').split('\r\n')
        headers = {}
        for line in lines[1:]:
            key, _, value = line.partition(':')
            headers[key.strip().lower()] = value.strip()
        length = int(headers.get('content-length', '0') or 0)
        if len(rest) < length:
            return False
        body = rest[:length].decode(errors='replace')
        self.buffer = rest[length:]
        log('<< ' + '\n   '.join(lines) + ('\n   ' + body.replace('\r\n', '\n   ') if body else ''))
        try:
            if lines[0].startswith('RTSP/'):
                self._on_response(lines[0], headers, body)
            else:
                self._on_request(lines[0].split(' ')[0], headers, body)
        except WfdError as error:
            self.source.fail(str(error))
        return True

    # WFD capability negotiation

    def _send_m1(self):
        self.request('OPTIONS', '*', 'M1')
        return GLib.SOURCE_REMOVE

    def _on_response(self, status_line, headers, body):
        tag = self.pending.pop(headers.get('cseq', ''), None)
        ok = status_line.split(' ')[1:2] == ['200']
        if tag in ('M1', 'keepalive', 'M5', 'teardown'):
            return
        if not ok:
            raise WfdError(f"L'écran a refusé la négociation ({tag}: {status_line})")
        if tag == 'M3':
            self._negotiate(parse_params(body))
        elif tag == 'M4':
            self.request('SET_PARAMETER', 'rtsp://localhost/wfd1.0', 'M5',
                         'wfd_trigger_method: SETUP\r\n')

    def _negotiate(self, params):
        args = self.source.args
        ports = params.get('wfd_client_rtp_ports', '').split()
        if len(ports) < 2:
            raise WfdError("L'écran n'a pas donné de port RTP")
        self.rtp_port = int(ports[1])
        formats = params.get('wfd_video_formats', 'none')
        if formats == 'none':
            raise WfdError("L'écran n'accepte pas de vidéo H.264")
        self.video = pick_video(formats, args.max_height, args.fps)
        args.idr_capable = params.get('wfd_idr_request_capability', '0').strip() == '1'
        audio_codecs = params.get('wfd_audio_codecs', 'none')
        aac = any(codec.split()[:1] == ['AAC'] and int(codec.split()[1], 16) & 0x1
                  for codec in audio_codecs.split(',') if len(codec.split()) >= 2)
        self.audio = (args.audio != 'none' and aac and shutil.which('pactl')
                      and Gst.ElementFactory.find('avenc_aac') is not None)
        audio_desc = 'AAC 00000001 00' if self.audio else 'none'
        body = (
            f'wfd_video_formats: {video_descriptor(*self.video[:4])}\r\n'
            f'wfd_audio_codecs: {audio_desc}\r\n'
            f'wfd_presentation_URL: rtsp://{self.local_ip}:{RTSP_PORT}/wfd1.0/streamid=0 none\r\n'
            f'wfd_client_rtp_ports: RTP/AVP/UDP;unicast {self.rtp_port} 0 mode=play\r\n'
        )
        self.request('SET_PARAMETER', 'rtsp://localhost/wfd1.0', 'M4', body)

    # Requests from the sink

    def _on_request(self, method, headers, body):
        cseq = headers.get('cseq', '0')
        session = {'Session': self.session_id}
        if method == 'OPTIONS':
            self.reply(cseq, extra={'Public': 'org.wfa.wfd1.0, SETUP, TEARDOWN, PLAY, '
                                              'PAUSE, GET_PARAMETER, SET_PARAMETER'})
            self.request('GET_PARAMETER', 'rtsp://localhost/wfd1.0', 'M3',
                         '\r\n'.join(M3_PARAMS) + '\r\n')
        elif method == 'SETUP':
            match = re.search(r'client_port=(\d+)', headers.get('transport', ''))
            if match:
                self.rtp_port = int(match.group(1))
            self.reply(cseq, extra={
                'Session': f'{self.session_id};timeout=30',
                'Transport': f'RTP/AVP/UDP;unicast;client_port={self.rtp_port};'
                             'server_port=19000-19001',
            })
            self._start_streamer()
        elif method == 'PLAY':
            self.reply(cseq, extra=session)
            self.streamer.play()
            self.streamer.force_keyframe()
            if not self.keepalive_id:
                self.keepalive_id = GLib.timeout_add_seconds(KEEPALIVE_S, self._keepalive)
            _p, _l, _t, _b, width, height, fps = self.video
            emit('streaming', f'Projection en cours ({width}×{height} à {fps} i/s)',
                 width=width, height=height, fps=fps, audio=bool(self.audio))
        elif method == 'PAUSE':
            self.reply(cseq, extra=session)
            if self.streamer:
                self.streamer.pause()
            emit('paused', "L'écran a mis la projection en pause")
        elif method == 'TEARDOWN':
            self.reply(cseq, extra=session)
            self.source.stop("L'écran a arrêté la projection")
        elif method == 'SET_PARAMETER':
            self.reply(cseq, extra=session)
            if 'wfd_idr_request' in body and self.streamer:
                self.streamer.force_keyframe()
        elif method == 'GET_PARAMETER':
            self.reply(cseq, extra=session)
        else:
            self.reply(cseq, '501 Not Implemented')

    def _start_streamer(self):
        if self.streamer:
            return
        if not self.video:
            raise WfdError('SETUP reçu avant la négociation')
        device = self.source.audio_route.start() if self.audio else None
        self.streamer = Streamer(self.source.args, self.peer_ip, self.rtp_port,
                                 self.video, device)
        self.streamer.on_error = lambda msg: self.source.fail(f'Erreur vidéo: {msg}')
        self.streamer.pause()

    def _keepalive(self):
        self.request('GET_PARAMETER', 'rtsp://localhost/wfd1.0', 'keepalive', session=True)
        return GLib.SOURCE_CONTINUE

    def teardown(self):
        self.request('SET_PARAMETER', 'rtsp://localhost/wfd1.0', 'teardown',
                     'wfd_trigger_method: TEARDOWN\r\n', session=True)

    def close(self):
        for source_id in (self.keepalive_id, self.watch_id):
            if source_id:
                GLib.source_remove(source_id)
        self.keepalive_id = self.watch_id = 0
        if self.streamer:
            self.streamer.stop()
            self.streamer = None
        try:
            self.conn.close()
        except OSError:
            pass


class WfdSource:
    def __init__(self, args):
        self.args = args
        self.loop = GLib.MainLoop()
        self.client = None
        self.device = None
        self.active = None
        self.session = None
        self.timeout_id = 0
        self.exit_code = 0
        self.stopping = False
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.audio_route = AudioRoute(args.audio)

    def run(self):
        for signum in (signal.SIGINT, signal.SIGTERM):
            GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signum, self._on_signal)
        try:
            self.server.bind(('0.0.0.0', self.args.port))
        except OSError as error:
            emit('error', f'Port RTSP {self.args.port} indisponible: {error}')
            return 1
        self.server.listen(1)
        GLib.io_add_watch(self.server.fileno(), GLib.PRIORITY_DEFAULT, GLib.IO_IN,
                          self._on_accept)
        if self.args.peer:
            GLib.idle_add(self._start_p2p)
        else:
            emit('waiting', f'En attente d\'un écran sur le port {self.args.port}')
        try:
            self.loop.run()
        finally:
            self.audio_route.restore()
        return self.exit_code

    # Wi-Fi Direct

    def _start_p2p(self):
        try:
            self.client = NM.Client.new(None)
        except GLib.Error as error:
            self.fail(f'NetworkManager indisponible: {error.message}')
            return GLib.SOURCE_REMOVE
        self.device = next((d for d in self.client.get_devices()
                            if isinstance(d, NM.DeviceWifiP2P)), None)
        if not self.device:
            self.fail('Aucune carte Wi-Fi compatible Wi-Fi Direct')
            return GLib.SOURCE_REMOVE
        emit('searching', 'Recherche de l\'écran…')
        self._set_timeout(P2P_TIMEOUT_S, "L'écran ne répond pas")
        self.device.start_find(GLib.Variant('a{sv}', {'timeout': GLib.Variant('i', 30)}),
                               None, None)
        self._try_connect()
        return GLib.SOURCE_REMOVE

    def _find_peer(self):
        wanted = self.args.peer.lower()
        return next((p for p in self.device.get_peers()
                     if (p.get_hw_address() or '').lower() == wanted), None)

    def _try_connect(self):
        peer = self._find_peer()
        if not peer:
            self._peer_handler = self.device.connect('peer-added', self._on_peer_added)
            return
        self.peer_name = peer.get_name() or self.args.peer
        emit('connecting', f'Connexion à {self.peer_name}… Acceptez sur l\'écran si demandé')
        connection = NM.SimpleConnection.new()
        s_con = NM.SettingConnection.new()
        s_con.set_property(NM.SETTING_CONNECTION_ID, f'Wireless Display {self.peer_name}')
        s_con.set_property(NM.SETTING_CONNECTION_TYPE, NM.SETTING_WIFI_P2P_SETTING_NAME)
        s_con.set_property(NM.SETTING_CONNECTION_AUTOCONNECT, False)
        connection.add_setting(s_con)
        s_p2p = NM.SettingWifiP2P.new()
        s_p2p.set_property(NM.SETTING_WIFI_P2P_PEER, peer.get_hw_address())
        s_p2p.set_property(NM.SETTING_WIFI_P2P_WFD_IES, GLib.Bytes.new(WFD_IES))
        connection.add_setting(s_p2p)
        s_ip4 = NM.SettingIP4Config.new()
        s_ip4.set_property(NM.SETTING_IP_CONFIG_METHOD, NM.SETTING_IP4_CONFIG_METHOD_AUTO)
        s_ip4.set_property(NM.SETTING_IP_CONFIG_NEVER_DEFAULT, True)
        connection.add_setting(s_ip4)
        s_ip6 = NM.SettingIP6Config.new()
        s_ip6.set_property(NM.SETTING_IP_CONFIG_METHOD, NM.SETTING_IP6_CONFIG_METHOD_DISABLED)
        connection.add_setting(s_ip6)
        options = GLib.Variant('a{sv}', {
            'bind-activation': GLib.Variant('s', 'dbus-client'),
            'persist': GLib.Variant('s', 'volatile'),
        })
        self.client.add_and_activate_connection2(connection, self.device, peer.get_path(),
                                                 options, None, self._on_activated)

    def _on_peer_added(self, device, peer):
        if (peer.get_hw_address() or '').lower() == self.args.peer.lower():
            device.handler_disconnect(self._peer_handler)
            self._try_connect()

    def _on_activated(self, client, result):
        try:
            self.active, _ = client.add_and_activate_connection2_finish(result)
        except GLib.Error as error:
            self.fail(f'Connexion Wi-Fi Direct impossible: {error.message}')
            return
        self.active.connect('notify::state', self._on_active_state)
        self._on_active_state(self.active)

    def _on_active_state(self, active, *_args):
        state = active.get_state()
        if state == NM.ActiveConnectionState.ACTIVATED:
            emit('negotiating', f'Connecté à {self.peer_name}, négociation…')
            self._set_timeout(RTSP_TIMEOUT_S, "L'écran ne démarre pas la session Miracast")
        elif state in (NM.ActiveConnectionState.DEACTIVATING,
                       NM.ActiveConnectionState.DEACTIVATED):
            self.active = None
            if not self.stopping:
                self.fail('Liaison Wi-Fi Direct coupée (connexion refusée ou perdue)')

    def _set_timeout(self, seconds, message):
        if self.timeout_id:
            GLib.source_remove(self.timeout_id)
        self.timeout_id = GLib.timeout_add_seconds(seconds, self._on_timeout, message)

    def _on_timeout(self, message):
        self.timeout_id = 0
        self.fail(message)
        return GLib.SOURCE_REMOVE

    # RTSP

    def _on_accept(self, _fd, _condition):
        conn, (peer_ip, _port) = self.server.accept()
        if self.session:
            conn.close()
            return True
        log(f'RTSP connection from {peer_ip}')
        if self.timeout_id:
            GLib.source_remove(self.timeout_id)
            self.timeout_id = 0
        conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.session = RtspSession(self, conn, peer_ip)
        return True

    # Shutdown

    def _on_signal(self):
        if self.session and self.session.streamer:
            self.session.teardown()
            GLib.timeout_add(800, self._stop_after_teardown)
        else:
            self.stop('Projection arrêtée')
        return GLib.SOURCE_REMOVE

    def _stop_after_teardown(self):
        self.stop('Projection arrêtée')
        return GLib.SOURCE_REMOVE

    def fail(self, message):
        if self.stopping:
            return
        self.exit_code = 1
        emit('error', message)
        self.stop(None)

    def stop(self, message):
        if self.stopping:
            return
        self.stopping = True
        if self.session:
            self.session.close()
            self.session = None
        if self.active:
            self.client.deactivate_connection(self.active, None)
            self.active = None
        if message:
            emit('stopped', message)
        self.loop.quit()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--peer', help='Adresse MAC Wi-Fi Direct de l\'écran')
    parser.add_argument('--port', type=int, default=RTSP_PORT)
    parser.add_argument('--bitrate', type=int, default=12000, help='kbit/s')
    parser.add_argument('--max-height', type=int, default=1080)
    parser.add_argument('--fps', type=int, default=60)
    parser.add_argument('--encoder', default='auto',
                        choices=['auto', 'x264', 'openh264', 'nvh264'])
    parser.add_argument('--audio', default='tv', choices=['tv', 'both', 'none'],
                        help='tv: son uniquement sur l\'écran, both: TV et PC, none: pas de son')
    parser.add_argument('--no-audio', dest='audio', action='store_const', const='none')
    parser.add_argument('--hide-pointer', dest='show_pointer', action='store_false')
    source = parser.add_mutually_exclusive_group()
    source.add_argument('--region', type=lambda v: [int(n) for n in v.split(',')],
                        metavar='X,Y,W,H', help='Zone du bureau à projeter (un écran)')
    source.add_argument('--window-xid', metavar='XID', help='Fenêtre X11 à projeter')
    source.add_argument('--window-id', type=int, help='Fenêtre Wayland (MetaWindow id)')
    source.add_argument('--virtual', action='store_true',
                        help='Écran virtuel étendu (Wayland)')
    args = parser.parse_args()
    if args.region and len(args.region) != 4:
        parser.error('--region attend X,Y,W,H')
    args.idr_capable = False
    Gst.init(None)
    sys.exit(WfdSource(args).run())


if __name__ == '__main__':
    main()
