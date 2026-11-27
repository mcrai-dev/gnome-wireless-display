#!/usr/bin/env python3
"""Minimal WFD sink used to test wfd-source.py without a TV."""
import socket
import sys
import time

HOST, PORT, RTP = sys.argv[1] if len(sys.argv) > 1 else '127.0.0.1', 7236, 15550
FORMATS = ('wfd_video_formats: 00 00 01 10 0001ffff 1fffffff 00000fff 00 0000 0000 00 none none, '
           '02 04 0001ffff 1fffffff 00000fff 00 0000 0000 00 none none\r\n'
           'wfd_audio_codecs: LPCM 00000002 00, AAC 00000001 00\r\n'
           f'wfd_client_rtp_ports: RTP/AVP/UDP;unicast {RTP} 0 mode=play\r\n'
           'wfd_idr_request_capability: 1\r\n')


def read(sock, buf=b''):
    while b'\r\n\r\n' not in buf:
        buf += sock.recv(4096)
    head, _, rest = buf.partition(b'\r\n\r\n')
    lines = head.decode().split('\r\n')
    headers = {k.strip().lower(): v.strip() for k, _, v in (l.partition(':') for l in lines[1:])}
    n = int(headers.get('content-length', 0))
    while len(rest) < n:
        rest += sock.recv(4096)
    return lines[0], headers, rest[:n].decode(), rest[n:]


def send(sock, text, body=''):
    if body:
        text += f'\r\nContent-Type: text/parameters\r\nContent-Length: {len(body)}'
    sock.sendall((text + '\r\n\r\n' + body).encode())


udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
udp.bind(('0.0.0.0', RTP))
udp.settimeout(10)
sock = socket.create_connection((HOST, PORT))
buf = b''
start, h, body, buf = read(sock, buf)
assert start.startswith('OPTIONS'), start
send(sock, f'RTSP/1.0 200 OK\r\nCSeq: {h["cseq"]}\r\nPublic: org.wfa.wfd1.0, GET_PARAMETER, SET_PARAMETER')
send(sock, 'OPTIONS * RTSP/1.0\r\nCSeq: 1\r\nRequire: org.wfa.wfd1.0')
cseq = 1
session = None
while True:
    start, h, body, buf = read(sock, buf)
    print('<<', start, '|', body.strip().replace('\r\n', ' | '))
    if start.startswith('RTSP/'):
        continue
    method = start.split()[0]
    if method == 'GET_PARAMETER' and body:
        send(sock, f'RTSP/1.0 200 OK\r\nCSeq: {h["cseq"]}', FORMATS)
    elif method == 'SET_PARAMETER' and 'wfd_trigger_method: SETUP' in body:
        send(sock, f'RTSP/1.0 200 OK\r\nCSeq: {h["cseq"]}')
        cseq += 1
        send(sock, f'SETUP rtsp://x/wfd1.0/streamid=0 RTSP/1.0\r\nCSeq: {cseq}\r\n'
                   f'Transport: RTP/AVP/UDP;unicast;client_port={RTP}')
        _s, h2, _b, buf = read(sock, buf)
        session = h2['session'].split(';')[0]
        print('SETUP ->', _s, h2.get('transport'))
        cseq += 1
        send(sock, f'PLAY rtsp://x/wfd1.0/streamid=0 RTSP/1.0\r\nCSeq: {cseq}\r\nSession: {session}')
        print('PLAY ->', read(sock, buf)[0])
        break
    else:
        send(sock, f'RTSP/1.0 200 OK\r\nCSeq: {h["cseq"]}')

total, packets, t0, ts = 0, 0, time.time(), set()
while time.time() - t0 < 6:
    data = udp.recv(2048)
    packets += 1
    total += len(data)
    payload = data[12:]
    for i in range(0, len(payload), 188):
        if payload[i] == 0x47:
            ts.add(((payload[i + 1] & 0x1f) << 8) | payload[i + 2])
print(f'RTP packets={packets} kbit/s={total * 8 / 6000:.0f} pt={data[1] & 0x7f} PIDs={sorted(hex(p) for p in ts)}')
cseq += 1
send(sock, f'TEARDOWN rtsp://x/wfd1.0/streamid=0 RTSP/1.0\r\nCSeq: {cseq}\r\nSession: {session}')
print('TEARDOWN ->', read(sock, buf)[0])
