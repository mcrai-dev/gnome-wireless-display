/* SPDX-License-Identifier: GPL-2.0-or-later */
'use strict';

const { Adw, Gio, Gtk } = imports.gi;
const ExtensionUtils = imports.misc.extensionUtils;

const PROFILES = ['presentation', 'video', 'low', 'custom'];
const PROFILE_LABELS = ['Présentation — 1080p, 30 i/s, texte net', 'Vidéo — 1080p, 60 i/s',
    'Wi-Fi faible — 720p, 30 i/s', 'Personnalisé'];
const HEIGHTS = [480, 720, 1080];
const FPS = [30, 60];
const ENCODERS = ['auto', 'x264', 'openh264', 'nvh264'];
const ENCODER_LABELS = ['Automatique', 'x264 (processeur)', 'OpenH264 (processeur)', 'NVENC (carte NVIDIA)'];
const AUDIO = ['tv', 'both', 'pc'];
const AUDIO_LABELS = ['Sur la TV uniquement', 'Sur la TV et le PC', 'Sur le PC uniquement'];

function init() {}

function comboRow(settings, key, title, values, labels, getter = 'get_string', setter = 'set_string') {
    const row = new Adw.ComboRow({ title, model: Gtk.StringList.new(labels) });
    row.selected = Math.max(0, values.indexOf(settings[getter](key)));
    row.connect('notify::selected', () => settings[setter](key, values[row.selected]));
    return row;
}

function switchRow(settings, key, title, subtitle = null) {
    const row = new Adw.ActionRow({ title, subtitle });
    const toggle = new Gtk.Switch({ valign: Gtk.Align.CENTER });
    settings.bind(key, toggle, 'active', Gio.SettingsBindFlags.DEFAULT);
    row.add_suffix(toggle);
    row.activatable_widget = toggle;
    return row;
}

function favoriteRow(settings) {
    const row = new Adw.ActionRow({ title: 'Écran favori' });
    const forget = new Gtk.Button({ label: 'Oublier', valign: Gtk.Align.CENTER });
    const update = () => {
        const address = settings.get_string('last-peer');
        row.subtitle = address
            ? `${settings.get_string('last-peer-name') || address} (${address})`
            : 'Aucun — le dernier écran utilisé devient le favori';
        forget.sensitive = address !== '';
    };
    forget.connect('clicked', () => {
        settings.set_string('last-peer', '');
        settings.set_string('last-peer-name', '');
    });
    settings.connect('changed::last-peer', update);
    update();
    row.add_suffix(forget);
    return row;
}

function shortcutRow(settings) {
    const row = new Adw.ActionRow({
        title: 'Raccourci clavier',
        subtitle: 'Lance ou arrête la projection sur l\'écran favori (ex. <Super><Alt>p)',
    });
    const entry = new Gtk.Entry({ valign: Gtk.Align.CENTER, width_chars: 16 });
    entry.text = settings.get_strv('toggle-shortcut')[0] ?? '';
    entry.connect('changed', () => {
        const text = entry.text.trim();
        const [ok, key, mods] = Gtk.accelerator_parse(text);
        const valid = text === '' || (ok && key !== 0 && mods !== 0);
        entry.remove_css_class('error');
        if (!valid) {
            entry.add_css_class('error');
            return;
        }
        settings.set_strv('toggle-shortcut', text ? [text] : []);
    });
    row.add_suffix(entry);
    return row;
}

function fillPreferencesWindow(window) {
    const settings = ExtensionUtils.getSettings();
    const page = new Adw.PreferencesPage();

    const connection = new Adw.PreferencesGroup({ title: 'Connexion' });
    connection.add(favoriteRow(settings));
    connection.add(switchRow(settings, 'auto-connect', 'Connexion automatique',
        'Projeter dès que l\'écran favori est détecté'));
    connection.add(switchRow(settings, 'auto-reconnect', 'Reconnexion automatique',
        'Jusqu\'à 3 nouvelles tentatives si la liaison est coupée'));
    connection.add(shortcutRow(settings));
    page.add(connection);

    const session = new Adw.PreferencesGroup({ title: 'Pendant la projection' });
    session.add(switchRow(settings, 'do-not-disturb', 'Ne pas déranger',
        'Masque les notifications pour qu\'elles n\'apparaissent pas sur la TV'));
    session.add(switchRow(settings, 'inhibit-sleep', 'Empêcher la mise en veille'));
    session.add(comboRow(settings, 'audio-output', 'Son', AUDIO, AUDIO_LABELS));
    session.add(switchRow(settings, 'show-pointer', 'Afficher le pointeur'));
    page.add(session);

    const video = new Adw.PreferencesGroup({ title: 'Qualité' });
    video.add(comboRow(settings, 'profile', 'Profil', PROFILES, PROFILE_LABELS));
    const custom = [
        comboRow(settings, 'max-height', 'Résolution maximale', HEIGHTS,
            HEIGHTS.map(h => `${h}p`), 'get_int', 'set_int'),
        comboRow(settings, 'fps', 'Images par seconde', FPS, FPS.map(f => `${f} i/s`),
            'get_int', 'set_int'),
    ];
    const bitrateRow = new Adw.ActionRow({ title: 'Débit', subtitle: 'kbit/s' });
    const bitrate = new Gtk.SpinButton({
        adjustment: new Gtk.Adjustment({ lower: 1000, upper: 20000, step_increment: 500 }),
        valign: Gtk.Align.CENTER,
    });
    settings.bind('bitrate', bitrate, 'value', Gio.SettingsBindFlags.DEFAULT);
    bitrateRow.add_suffix(bitrate);
    custom.push(bitrateRow);
    const updateCustom = () => {
        const enabled = settings.get_string('profile') === 'custom';
        custom.forEach(row => (row.sensitive = enabled));
    };
    settings.connect('changed::profile', updateCustom);
    updateCustom();
    custom.forEach(row => video.add(row));
    video.add(comboRow(settings, 'encoder', 'Encodeur', ENCODERS, ENCODER_LABELS));
    page.add(video);

    window.add(page);
}
