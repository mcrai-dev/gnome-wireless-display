/* Wireless Display — Miracast casting from the GNOME top bar.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
'use strict';

const { Gio, GLib, GObject, NM, St } = imports.gi;
const ExtensionUtils = imports.misc.extensionUtils;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;

const Me = ExtensionUtils.getCurrentExtension();

const ICON = 'video-display-symbolic';
const ICON_ACTIVE = 'screen-shared-symbolic';
const FIND_INTERVAL_S = 25;
const BUSY_STATES = ['searching', 'connecting', 'negotiating'];
const ACTIVE_STATES = [...BUSY_STATES, 'streaming', 'paused'];

function hasWfd(peer) {
    const ies = peer.get_wfd_ies();
    return ies !== null && ies.get_size() > 0;
}

class Discovery {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._device = null;
        this._deviceSignals = [];
        this._findId = 0;
        this._cancellable = new Gio.Cancellable();
        NM.Client.new_async(this._cancellable, (_o, res) => {
            try {
                this._client = NM.Client.new_finish(res);
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    logError(e, 'Wireless Display: NetworkManager');
                return;
            }
            this._clientSignals = [
                this._client.connect('device-added', () => this._pickDevice()),
                this._client.connect('device-removed', () => this._pickDevice()),
            ];
            this._pickDevice();
        });
    }

    get available() {
        return this._device !== null;
    }

    get peers() {
        if (!this._device)
            return [];
        return this._device.get_peers().filter(hasWfd)
            .sort((a, b) => b.get_strength() - a.get_strength());
    }

    _pickDevice() {
        const device = this._client.get_devices()
            .find(d => d instanceof NM.DeviceWifiP2P) ?? null;
        if (device === this._device)
            return;
        this._disconnectDevice();
        this._device = device;
        if (device) {
            this._deviceSignals = [
                device.connect('peer-added', () => this._onChanged()),
                device.connect('peer-removed', () => this._onChanged()),
            ];
        }
        this._onChanged();
    }

    _disconnectDevice() {
        this._deviceSignals.forEach(id => GObject.signal_handler_disconnect(this._device, id));
        this._deviceSignals = [];
    }

    _find() {
        if (!this._device)
            return;
        const options = new GLib.Variant('a{sv}', {
            timeout: new GLib.Variant('i', FIND_INTERVAL_S + 5),
        });
        this._device.start_find(options, null, (device, res) => {
            try {
                device.start_find_finish(res);
            } catch (e) {
                log(`Wireless Display: recherche impossible: ${e.message}`);
            }
        });
    }

    start() {
        if (this._findId)
            return;
        this._find();
        this._findId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, FIND_INTERVAL_S, () => {
            this._find();
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        if (this._findId)
            GLib.source_remove(this._findId);
        this._findId = 0;
    }

    destroy() {
        this.stop();
        this._cancellable.cancel();
        if (this._device)
            this._disconnectDevice();
        if (this._client)
            this._clientSignals.forEach(id => GObject.signal_handler_disconnect(this._client, id));
        this._device = null;
        this._client = null;
    }
}

class Caster {
    constructor(settings, onChanged) {
        this._settings = settings;
        this._onChanged = onChanged;
        this._process = null;
        this.state = 'idle';
        this.message = '';
        this.peerName = '';
    }

    get active() {
        return this._process !== null;
    }

    start(address, name) {
        if (this._process)
            return;
        const s = this._settings;
        const argv = ['python3', GLib.build_filenamev([Me.path, 'wfd-source.py']),
            '--peer', address,
            '--bitrate', `${s.get_int('bitrate')}`,
            '--max-height', `${s.get_int('max-height')}`,
            '--fps', `${s.get_int('fps')}`,
            '--encoder', s.get_string('encoder')];
        if (!s.get_boolean('audio'))
            argv.push('--no-audio');
        if (!s.get_boolean('show-pointer'))
            argv.push('--hide-pointer');

        const logDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'wireless-display']);
        GLib.mkdir_with_parents(logDir, 0o755);
        const launcher = new Gio.SubprocessLauncher({ flags: Gio.SubprocessFlags.STDOUT_PIPE });
        launcher.set_stderr_file_path(GLib.build_filenamev([logDir, 'source.log']));
        try {
            this._process = launcher.spawnv(argv);
        } catch (e) {
            this._set('error', `Impossible de lancer la projection : ${e.message}`);
            return;
        }
        s.set_string('last-peer', address);
        s.set_string('last-peer-name', name);
        this.peerName = name;
        this._set('searching', `Recherche de ${name}…`);

        const process = this._process;
        const stdout = new Gio.DataInputStream({
            base_stream: process.get_stdout_pipe(),
            close_base_stream: true,
        });
        this._readLine(process, stdout);
        process.wait_async(null, () => this._onExit(process));
    }

    _readLine(process, stdout) {
        stdout.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch (e) {
                return;
            }
            if (line === null)
                return;
            if (process === this._process) {
                try {
                    const status = JSON.parse(line);
                    this._set(status.state, status.message);
                } catch (e) {
                    log(`Wireless Display: ${line}`);
                }
            }
            this._readLine(process, stdout);
        });
    }

    _onExit(process) {
        if (process !== this._process)
            return;
        this._process = null;
        if (ACTIVE_STATES.includes(this.state)) {
            const code = process.get_if_exited() ? process.get_exit_status() : -1;
            this._set(code === 0 ? 'stopped' : 'error',
                code === 0 ? 'Projection arrêtée' : 'La projection s\'est arrêtée de façon inattendue');
        } else {
            this._onChanged();
        }
    }

    _set(state, message) {
        const previous = this.state;
        this.state = state;
        this.message = message ?? '';
        if (state === 'error' && previous !== 'error')
            Main.notifyError('Wireless Display', this.message);
        else if (state === 'streaming' && previous !== 'paused' && previous !== 'streaming')
            Main.notify('Wireless Display', `Projection sur ${this.peerName}`);
        this._onChanged();
    }

    stop() {
        this._process?.send_signal(15);
    }

    destroy() {
        this.stop();
        this._process = null;
    }
}

const CastButton = GObject.registerClass(
class CastButton extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'Wireless Display');
        this._ext = extension;

        this._icon = new St.Icon({ icon_name: ICON, style_class: 'system-status-icon' });
        this.add_child(this._icon);

        this._status = new PopupMenu.PopupMenuItem('', { reactive: false });
        this._status.label.add_style_class_name('wireless-display-status');
        this.menu.addMenuItem(this._status);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Écrans disponibles'));
        this._peerSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._peerSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._stopItem = this.menu.addAction('Arrêter la projection', () => extension.caster.stop());
        this.menu.addAction('Paramètres de projection', () => ExtensionUtils.openPrefs());

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                extension.discovery.start();
            else if (!extension.caster.active)
                extension.discovery.stop();
        });
        this.sync();
    }

    sync() {
        const { caster, discovery, settings } = this._ext;
        const streaming = caster.active && ['streaming', 'paused'].includes(caster.state);
        const busy = caster.active && BUSY_STATES.includes(caster.state);
        this._icon.icon_name = streaming ? ICON_ACTIVE : ICON;
        this._icon.opacity = busy ? 150 : 255;
        if (streaming)
            this._icon.add_style_class_name('wireless-display-active');
        else
            this._icon.remove_style_class_name('wireless-display-active');

        let status = caster.message;
        if (!status && !discovery.available)
            status = 'Wi-Fi Direct indisponible';
        else if (!status)
            status = 'Choisissez un écran à projeter';
        this._status.label.text = status;
        this._stopItem.visible = caster.active;

        this._peerSection.removeAll();
        const peers = discovery.peers;
        if (peers.length === 0) {
            this._peerSection.addMenuItem(new PopupMenu.PopupMenuItem(
                discovery.available ? 'Recherche des écrans…' : 'Aucune carte Wi-Fi Direct',
                { reactive: false }));
        }
        const last = settings.get_string('last-peer').toLowerCase();
        for (const peer of peers) {
            const address = peer.get_hw_address();
            const name = peer.get_name() || address;
            const current = caster.active && address.toLowerCase() === last;
            const item = new PopupMenu.PopupImageMenuItem(name, ICON);
            item.setOrnament(current ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => {
                if (current)
                    return;
                if (caster.active)
                    caster.stop();
                this._ext.startWhenIdle(address, name);
            });
            this._peerSection.addMenuItem(item);
        }
    }
});

class Extension {
    enable() {
        this.settings = ExtensionUtils.getSettings();
        this._pending = null;
        const changed = () => this._sync();
        this.discovery = new Discovery(changed);
        this.caster = new Caster(this.settings, changed);
        this._button = new CastButton(this);
        Main.panel.addToStatusArea(Me.metadata.uuid, this._button);
    }

    startWhenIdle(address, name) {
        if (this.caster.active)
            this._pending = { address, name };
        else
            this.caster.start(address, name);
    }

    _sync() {
        if (!this._button)
            return;
        if (this._pending && !this.caster.active) {
            const { address, name } = this._pending;
            this._pending = null;
            this.caster.start(address, name);
        }
        this._button.sync();
    }

    disable() {
        this._button?.destroy();
        this._button = null;
        this.caster?.destroy();
        this.caster = null;
        this.discovery?.destroy();
        this.discovery = null;
        this.settings = null;
    }
}

function init() {
    return new Extension();
}
