/* Wireless Display — Miracast casting from the GNOME top bar.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
'use strict';

const { Gio, GLib, GObject, Meta, NM, Shell, St } = imports.gi;
const ExtensionUtils = imports.misc.extensionUtils;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;

const Me = ExtensionUtils.getCurrentExtension();

const ICON = 'video-display-symbolic';
const ICON_ACTIVE = 'screen-shared-symbolic';
const MENU_FIND_INTERVAL_S = 25;
const AUTO_FIND_INTERVAL_S = 60;
const FIND_DURATION_S = 30;
const RECONNECT_DELAY_S = 3;
const RECONNECT_ATTEMPTS = 3;
const BUSY_STATES = ['searching', 'connecting', 'negotiating'];
const ACTIVE_STATES = [...BUSY_STATES, 'streaming', 'paused'];
const INHIBIT_SUSPEND_AND_IDLE = 4 | 8;

const PROFILES = {
    presentation: { label: 'Présentation (texte net)', height: 1080, fps: 30, bitrate: 12000 },
    video: { label: 'Vidéo (60 i/s)', height: 1080, fps: 60, bitrate: 15000 },
    low: { label: 'Wi-Fi faible (720p)', height: 720, fps: 30, bitrate: 5000 },
    custom: { label: 'Personnalisé' },
};
const AUDIO_OUTPUTS = {
    tv: { label: 'Sur la TV uniquement', arg: 'tv' },
    both: { label: 'Sur la TV et le PC', arg: 'both' },
    pc: { label: 'Sur le PC uniquement', arg: 'none' },
};

function hasWfd(peer) {
    const ies = peer.get_wfd_ies();
    return ies !== null && ies.get_size() > 0;
}

function sameAddress(a, b) {
    return a.toLowerCase() === b.toLowerCase();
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

    _find(seconds) {
        if (!this._device)
            return;
        const options = new GLib.Variant('a{sv}', {
            timeout: new GLib.Variant('i', seconds),
        });
        this._device.start_find(options, null, (device, res) => {
            try {
                device.start_find_finish(res);
            } catch (e) {
                log(`Wireless Display: recherche impossible: ${e.message}`);
            }
        });
    }

    // Scans for `FIND_DURATION_S` every `interval` seconds until stop().
    start(interval) {
        if (this._findId && this._interval === interval)
            return;
        this.stop();
        this._interval = interval;
        this._find(Math.min(interval, FIND_DURATION_S));
        this._findId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this._find(Math.min(interval, FIND_DURATION_S));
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
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._process = null;
        this.state = 'idle';
        this.message = '';
        this.peerName = '';
        this.address = '';
        this.userStopped = false;
    }

    get active() {
        return this._process !== null;
    }

    start(address, name, args) {
        if (this._process)
            return;
        const argv = ['python3', GLib.build_filenamev([Me.path, 'wfd-source.py']),
            '--peer', address, ...args];
        const logDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'wireless-display']);
        GLib.mkdir_with_parents(logDir, 0o755);
        const launcher = new Gio.SubprocessLauncher({ flags: Gio.SubprocessFlags.STDOUT_PIPE });
        launcher.set_stderr_file_path(GLib.build_filenamev([logDir, 'source.log']));
        this.address = address;
        this.peerName = name;
        this.userStopped = false;
        try {
            this._process = launcher.spawnv(argv);
        } catch (e) {
            this._set('error', `Impossible de lancer la projection : ${e.message}`);
            return;
        }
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
        this.state = state;
        this.message = message ?? '';
        this._onChanged();
    }

    stop() {
        if (!this._process)
            return;
        this.userStopped = true;
        this._process.send_signal(15);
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
        this._favoriteItem = this.menu.addAction('', () => extension.startFavorite());
        this._stopItem = this.menu.addAction('Arrêter la projection', () => extension.stop());

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Écrans disponibles'));
        this._peerSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._peerSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._sourceMenu = new PopupMenu.PopupSubMenuMenuItem('', false);
        this._windowMenu = new PopupMenu.PopupSubMenuMenuItem('Une fenêtre…', false);
        this._profileMenu = new PopupMenu.PopupSubMenuMenuItem('', false);
        this._audioMenu = new PopupMenu.PopupSubMenuMenuItem('', false);
        [this._sourceMenu, this._windowMenu, this._profileMenu, this._audioMenu]
            .forEach(item => this.menu.addMenuItem(item));
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Paramètres de projection', () => ExtensionUtils.openPrefs());

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._rebuildOptions();
            extension.updateDiscovery(open);
        });
        this.sync();
    }

    _addChoice(menu, label, selected, callback) {
        const item = new PopupMenu.PopupMenuItem(label);
        item.setOrnament(selected ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        item.connect('activate', callback);
        menu.menu.addMenuItem(item);
        return item;
    }

    _rebuildOptions() {
        const ext = this._ext;
        const { settings } = ext;
        const source = settings.get_string('source');
        const monitors = Main.layoutManager.monitors;
        const primary = Main.layoutManager.primaryIndex;
        const index = ext.monitorIndex();

        this._sourceMenu.menu.removeAll();
        this._sourceMenu.label.text = `Source : ${ext.sourceLabel()}`;
        monitors.forEach((m, i) => {
            const role = i === primary ? 'principal' : 'étendu';
            this._addChoice(this._sourceMenu, `Écran ${i + 1} (${role}) — ${m.width}×${m.height}`,
                source === 'monitor' && index === i, () => ext.setSource('monitor', i));
        });
        if (monitors.length > 1) {
            this._addChoice(this._sourceMenu, 'Tout le bureau', source === 'desktop',
                () => ext.setSource('desktop'));
        }
        if (Meta.is_wayland_compositor()) {
            this._addChoice(this._sourceMenu, 'Étendre (écran virtuel)', source === 'virtual',
                () => ext.setSource('virtual'));
        } else if (monitors.length === 1) {
            const item = new PopupMenu.PopupMenuItem(
                'Étendre : branchez un adaptateur HDMI ou ouvrez une session Wayland',
                { reactive: false });
            this._sourceMenu.menu.addMenuItem(item);
        }

        this._windowMenu.menu.removeAll();
        const windows = global.display.list_all_windows()
            .filter(w => w.get_window_type() === Meta.WindowType.NORMAL && !w.is_skip_taskbar());
        for (const w of windows) {
            const title = w.get_title() || w.get_wm_class() || 'Fenêtre';
            this._addChoice(this._windowMenu, title.length > 48 ? `${title.slice(0, 47)}…` : title,
                source === 'window' && ext.window === w, () => ext.setWindow(w));
        }
        this._windowMenu.visible = windows.length > 0;

        this._profileMenu.menu.removeAll();
        const profile = settings.get_string('profile');
        this._profileMenu.label.text = `Qualité : ${PROFILES[profile]?.label ?? profile}`;
        for (const [key, { label }] of Object.entries(PROFILES)) {
            this._addChoice(this._profileMenu, label, key === profile,
                () => ext.setOption('profile', key));
        }

        this._audioMenu.menu.removeAll();
        const audio = settings.get_string('audio-output');
        this._audioMenu.label.text = `Son : ${AUDIO_OUTPUTS[audio]?.label ?? audio}`;
        for (const [key, { label }] of Object.entries(AUDIO_OUTPUTS)) {
            this._addChoice(this._audioMenu, label, key === audio,
                () => ext.setOption('audio-output', key));
        }
    }

    sync() {
        const ext = this._ext;
        const { caster, discovery, settings } = ext;
        const busy = ext.reconnecting || (caster.active && BUSY_STATES.includes(caster.state));
        const streaming = caster.active && ['streaming', 'paused'].includes(caster.state);
        this._icon.icon_name = streaming ? ICON_ACTIVE : ICON;
        this._icon.opacity = busy ? 150 : 255;
        if (streaming)
            this._icon.add_style_class_name('wireless-display-active');
        else
            this._icon.remove_style_class_name('wireless-display-active');

        let status = ext.statusMessage();
        if (!status && !discovery.available)
            status = 'Wi-Fi Direct indisponible';
        else if (!status)
            status = 'Choisissez un écran à projeter';
        this._status.label.text = status;

        const favorite = settings.get_string('last-peer');
        const favoriteName = settings.get_string('last-peer-name') || favorite;
        this._favoriteItem.label.text = `Projeter sur ${favoriteName}`;
        this._favoriteItem.visible = favorite !== '' && !ext.sessionActive;
        this._stopItem.visible = ext.sessionActive;

        this._peerSection.removeAll();
        const peers = discovery.peers;
        if (peers.length === 0) {
            this._peerSection.addMenuItem(new PopupMenu.PopupMenuItem(
                discovery.available ? 'Recherche des écrans…' : 'Aucune carte Wi-Fi Direct',
                { reactive: false }));
        }
        for (const peer of peers) {
            const address = peer.get_hw_address();
            const name = peer.get_name() || address;
            const current = ext.sessionActive && sameAddress(address, caster.address);
            const label = sameAddress(address, favorite) ? `${name}  ★` : name;
            const item = new PopupMenu.PopupImageMenuItem(label, ICON);
            item.setOrnament(current ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => {
                if (!current)
                    ext.castTo(address, name);
            });
            this._peerSection.addMenuItem(item);
        }
    }
});

class Extension {
    enable() {
        this.settings = ExtensionUtils.getSettings();
        this._notifications = new Gio.Settings({ schema_id: 'org.gnome.desktop.notifications' });
        if (this.settings.get_boolean('restore-banners')) {
            this._notifications.set_boolean('show-banners', true);
            this.settings.set_boolean('restore-banners', false);
        }
        this.window = null;
        this._pending = null;
        this._session = false;
        this._inhibitCookie = 0;
        this._reconnectId = 0;
        this._attempts = 0;
        this._autoSuppressed = false;
        this._menuOpen = false;
        this._lastError = '';

        const changed = () => this._sync();
        this.discovery = new Discovery(changed);
        this.caster = new Caster(changed);
        this._button = new CastButton(this);
        Main.panel.addToStatusArea(Me.metadata.uuid, this._button);

        this._settingsId = this.settings.connect('changed::auto-connect', () => this.updateDiscovery());
        Main.wm.addKeybinding('toggle-shortcut', this.settings, Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => this.toggle());
        this.updateDiscovery();
    }

    get sessionActive() {
        return this.caster.active || this._reconnectId !== 0 || this._pending !== null;
    }

    get reconnecting() {
        return this._reconnectId !== 0;
    }

    statusMessage() {
        if (this._reconnectId)
            return `Connexion perdue, nouvelle tentative (${this._attempts}/${RECONNECT_ATTEMPTS})…`;
        return this.caster.message;
    }

    // Capture arguments for wfd-source.py

    monitorIndex() {
        const index = this.settings.get_int('monitor-index');
        const count = Main.layoutManager.monitors.length;
        return index >= 0 && index < count ? index : Main.layoutManager.primaryIndex;
    }

    sourceLabel() {
        const source = this.settings.get_string('source');
        if (source === 'window' && this.window)
            return `fenêtre « ${this.window.get_title()} »`;
        if (source === 'desktop')
            return 'tout le bureau';
        if (source === 'virtual')
            return 'écran étendu';
        return `écran ${this.monitorIndex() + 1}`;
    }

    _sourceArgs() {
        const source = this.settings.get_string('source');
        if (source === 'virtual' && Meta.is_wayland_compositor())
            return ['--virtual'];
        if (source === 'window' && this.window) {
            return Meta.is_wayland_compositor()
                ? ['--window-id', `${this.window.get_id()}`]
                : ['--window-xid', this.window.get_description()];
        }
        if (source === 'desktop')
            return [];
        const m = Main.layoutManager.monitors[this.monitorIndex()];
        return ['--region', `${m.x},${m.y},${m.width},${m.height}`];
    }

    _args() {
        const s = this.settings;
        const profile = PROFILES[s.get_string('profile')] ?? PROFILES.presentation;
        const custom = profile.height === undefined;
        const args = [
            '--bitrate', `${custom ? s.get_int('bitrate') : profile.bitrate}`,
            '--max-height', `${custom ? s.get_int('max-height') : profile.height}`,
            '--fps', `${custom ? s.get_int('fps') : profile.fps}`,
            '--encoder', s.get_string('encoder'),
            '--audio', (AUDIO_OUTPUTS[s.get_string('audio-output')] ?? AUDIO_OUTPUTS.tv).arg,
            ...this._sourceArgs(),
        ];
        if (!s.get_boolean('show-pointer'))
            args.push('--hide-pointer');
        return args;
    }

    // Actions

    castTo(address, name) {
        this._cancelReconnect();
        this._attempts = 0;
        this._lastError = '';
        this.settings.set_string('last-peer', address);
        this.settings.set_string('last-peer-name', name);
        if (this.caster.active) {
            this._pending = { address, name };
            this.caster.stop();
        } else {
            this.caster.start(address, name, this._args());
        }
        this._sync();
    }

    startFavorite() {
        const address = this.settings.get_string('last-peer');
        if (address)
            this.castTo(address, this.settings.get_string('last-peer-name') || address);
        else
            this._button.menu.open();
    }

    stop() {
        this._pending = null;
        this._cancelReconnect();
        this._autoSuppressed = true;
        this.caster.stop();
        this._sync();
    }

    toggle() {
        if (this.sessionActive)
            this.stop();
        else
            this.startFavorite();
    }

    _restart() {
        if (this.caster.active)
            this.castTo(this.caster.address, this.caster.peerName);
    }

    setSource(source, index = -1) {
        this.settings.set_string('source', source);
        if (index >= 0)
            this.settings.set_int('monitor-index', index);
        this._restart();
    }

    setWindow(window) {
        if (this._windowId)
            this.window.disconnect(this._windowId);
        this.window = window;
        this._windowId = window.connect('unmanaged', () => {
            this.window = null;
            this._windowId = 0;
            if (this.settings.get_string('source') === 'window')
                this.setSource('monitor');
        });
        this.setSource('window');
    }

    setOption(key, value) {
        this.settings.set_string(key, value);
        this._restart();
    }

    // Discovery and automatic connection

    updateDiscovery(menuOpen = this._menuOpen) {
        this._menuOpen = menuOpen;
        if (menuOpen)
            this.discovery.start(MENU_FIND_INTERVAL_S);
        else if (this.settings.get_boolean('auto-connect') && !this.sessionActive &&
                 this.settings.get_string('last-peer'))
            this.discovery.start(AUTO_FIND_INTERVAL_S);
        else
            this.discovery.stop();
    }

    _autoConnect() {
        const favorite = this.settings.get_string('last-peer');
        if (!favorite || !this.settings.get_boolean('auto-connect'))
            return;
        const peer = this.discovery.peers.find(p => sameAddress(p.get_hw_address(), favorite));
        if (!peer) {
            this._autoSuppressed = false;
            return;
        }
        if (!this.sessionActive && !this._autoSuppressed)
            this.castTo(peer.get_hw_address(), peer.get_name() || favorite);
    }

    // Reconnection

    _cancelReconnect() {
        if (this._reconnectId)
            GLib.source_remove(this._reconnectId);
        this._reconnectId = 0;
    }

    _onCasterExited() {
        const { caster } = this;
        if (this._pending) {
            const { address, name } = this._pending;
            this._pending = null;
            caster.start(address, name, this._args());
            return;
        }
        if (caster.state === 'stopped' && !caster.userStopped)
            this._autoSuppressed = true;
        if (caster.state !== 'error' || caster.userStopped)
            return;
        this._lastError = caster.message;
        if (!this.settings.get_boolean('auto-reconnect') || this._attempts >= RECONNECT_ATTEMPTS)
            return;
        this._attempts++;
        const { address, peerName } = caster;
        this._reconnectId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, RECONNECT_DELAY_S, () => {
            this._reconnectId = 0;
            caster.start(address, peerName, this._args());
            return GLib.SOURCE_REMOVE;
        });
    }

    // Do Not Disturb and sleep inhibition while casting

    _beginSession() {
        this._session = true;
        if (this.settings.get_boolean('do-not-disturb') &&
            this._notifications.get_boolean('show-banners')) {
            this._notifications.set_boolean('show-banners', false);
            this.settings.set_boolean('restore-banners', true);
        }
        if (this.settings.get_boolean('inhibit-sleep')) {
            Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
                'org.gnome.SessionManager', 'Inhibit',
                new GLib.Variant('(susu)', [Me.metadata.uuid, 0, 'Projection en cours',
                    INHIBIT_SUSPEND_AND_IDLE]),
                new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null, (bus, res) => {
                    try {
                        const [cookie] = bus.call_finish(res).deep_unpack();
                        if (this._session)
                            this._inhibitCookie = cookie;
                        else
                            this._uninhibit(cookie);
                    } catch (e) {
                        logError(e, 'Wireless Display: inhibit');
                    }
                });
        }
    }

    _uninhibit(cookie) {
        Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Uninhibit', new GLib.Variant('(u)', [cookie]),
            null, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    _endSession() {
        this._session = false;
        if (this._inhibitCookie)
            this._uninhibit(this._inhibitCookie);
        this._inhibitCookie = 0;
        if (this.settings.get_boolean('restore-banners')) {
            this._notifications.set_boolean('show-banners', true);
            this.settings.set_boolean('restore-banners', false);
        }
        if (this._lastError && !this.caster.userStopped) {
            Main.notifyError('Wireless Display', this._lastError);
            this._autoSuppressed = true;
        }
        this._lastError = '';
    }

    _sync() {
        if (!this._button)
            return;
        if (!this.caster.active && this._wasActive)
            this._onCasterExited();
        this._wasActive = this.caster.active;
        if (this.caster.state === 'streaming')
            this._attempts = 0;

        if (this.sessionActive && !this._session)
            this._beginSession();
        else if (!this.sessionActive && this._session)
            this._endSession();

        this._autoConnect();
        this.updateDiscovery();
        this._button.sync();
    }

    disable() {
        Main.wm.removeKeybinding('toggle-shortcut');
        this.settings.disconnect(this._settingsId);
        if (this._windowId)
            this.window.disconnect(this._windowId);
        this._windowId = 0;
        this.window = null;
        this._pending = null;
        this._cancelReconnect();
        this.caster.destroy();
        if (this._session)
            this._endSession();
        this._button.destroy();
        this._button = null;
        this.discovery.destroy();
        this.discovery = null;
        this.caster = null;
        this._notifications = null;
        this.settings = null;
    }
}

function init() {
    return new Extension();
}
