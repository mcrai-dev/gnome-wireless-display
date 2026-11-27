/* Wireless Display — Miracast casting from GNOME Quick Settings.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
'use strict';

const { Gio, GLib, GObject, NM } = imports.gi;
const ExtensionUtils = imports.misc.extensionUtils;
const Main = imports.ui.main;
const PopupMenu = imports.ui.popupMenu;
const QuickSettings = imports.ui.quickSettings;

const Me = ExtensionUtils.getCurrentExtension();
const QuickSettingsMenu = Main.panel.statusArea.quickSettings;

const ICON = 'video-display-symbolic';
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
            this._clientSignals.forEach(id => this._client.disconnect(id));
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

const CastToggle = GObject.registerClass(
class CastToggle extends QuickSettings.QuickMenuToggle {
    _init(extension) {
        super._init({ label: 'Projeter', iconName: ICON, toggleMode: false });
        this._ext = extension;

        this.menu.setHeader(ICON, 'Projeter l\'écran', '');
        this._peerSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._peerSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._stopItem = this.menu.addAction('Arrêter la projection', () => extension.caster.stop());
        this.menu.addAction('Paramètres de projection', () => ExtensionUtils.openPrefs());

        this.connect('clicked', () => this._onClicked());
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                extension.discovery.start();
            else if (!extension.caster.active)
                extension.discovery.stop();
        });
        this.sync();
    }

    _onClicked() {
        const { caster, settings, discovery } = this._ext;
        if (caster.active) {
            caster.stop();
            return;
        }
        const address = settings.get_string('last-peer');
        const known = discovery.peers.find(p => p.get_hw_address().toLowerCase() === address.toLowerCase());
        if (address && known)
            caster.start(address, known.get_name() || settings.get_string('last-peer-name'));
        else
            this.menu.open();
    }

    sync() {
        const { caster, discovery, settings } = this._ext;
        const active = caster.active && ACTIVE_STATES.includes(caster.state);
        this.checked = active;
        this.label = active && caster.peerName ? caster.peerName : 'Projeter';

        let subtitle = caster.message;
        if (!subtitle && !discovery.available)
            subtitle = 'Wi-Fi Direct indisponible';
        else if (!subtitle)
            subtitle = 'Choisissez un écran';
        this.menu.setHeader(ICON, 'Projeter l\'écran', subtitle);
        this._stopItem.visible = caster.active;

        this._peerSection.removeAll();
        const peers = discovery.peers;
        if (peers.length === 0) {
            const item = new PopupMenu.PopupMenuItem(
                discovery.available ? 'Recherche des écrans…' : 'Aucune carte Wi-Fi Direct', { reactive: false });
            this._peerSection.addMenuItem(item);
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

const CastIndicator = GObject.registerClass(
class CastIndicator extends QuickSettings.SystemIndicator {
    _init(extension) {
        super._init();
        this._indicator = this._addIndicator();
        this._indicator.icon_name = ICON;
        this._indicator.visible = false;
        this.toggle = new CastToggle(extension);
        this.quickSettingsItems.push(this.toggle);
        QuickSettingsMenu._indicators.insert_child_at_index(this, 0);
        QuickSettingsMenu._addItems(this.quickSettingsItems);
    }

    sync(streaming) {
        this._indicator.visible = streaming;
        this.toggle.sync();
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});

class Extension {
    enable() {
        this.settings = ExtensionUtils.getSettings();
        this._pending = null;
        const changed = () => this._sync();
        this.discovery = new Discovery(changed);
        this.caster = new Caster(this.settings, changed);
        this._indicator = new CastIndicator(this);
    }

    startWhenIdle(address, name) {
        if (this.caster.active)
            this._pending = { address, name };
        else
            this.caster.start(address, name);
    }

    _sync() {
        if (!this._indicator)
            return;
        if (this._pending && !this.caster.active) {
            const { address, name } = this._pending;
            this._pending = null;
            this.caster.start(address, name);
        }
        this._indicator.sync(this.caster.active && ['streaming', 'paused'].includes(this.caster.state));
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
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
