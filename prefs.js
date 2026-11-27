/* SPDX-License-Identifier: GPL-2.0-or-later */
'use strict';

const { Adw, Gio, Gtk } = imports.gi;
const ExtensionUtils = imports.misc.extensionUtils;

const HEIGHTS = [480, 720, 1080];
const FPS = [30, 60];
const ENCODERS = ['auto', 'x264', 'openh264', 'nvh264'];
const ENCODER_LABELS = ['Automatique', 'x264 (processeur)', 'OpenH264 (processeur)', 'NVENC (carte NVIDIA)'];

function init() {}

function comboRow(settings, key, title, values, labels, getter, setter) {
    const row = new Adw.ComboRow({ title, model: Gtk.StringList.new(labels) });
    row.selected = Math.max(0, values.indexOf(settings[getter](key)));
    row.connect('notify::selected', () => settings[setter](key, values[row.selected]));
    return row;
}

function switchRow(settings, key, title, subtitle) {
    const row = new Adw.ActionRow({ title, subtitle });
    const toggle = new Gtk.Switch({ valign: Gtk.Align.CENTER });
    settings.bind(key, toggle, 'active', Gio.SettingsBindFlags.DEFAULT);
    row.add_suffix(toggle);
    row.activatable_widget = toggle;
    return row;
}

function fillPreferencesWindow(window) {
    const settings = ExtensionUtils.getSettings();
    const page = new Adw.PreferencesPage();

    const video = new Adw.PreferencesGroup({ title: 'Vidéo' });
    video.add(comboRow(settings, 'max-height', 'Résolution maximale', HEIGHTS,
        HEIGHTS.map(h => `${h}p`), 'get_int', 'set_int'));
    video.add(comboRow(settings, 'fps', 'Images par seconde', FPS,
        FPS.map(f => `${f} i/s`), 'get_int', 'set_int'));
    video.add(comboRow(settings, 'encoder', 'Encodeur', ENCODERS, ENCODER_LABELS,
        'get_string', 'set_string'));

    const bitrateRow = new Adw.ActionRow({ title: 'Débit', subtitle: 'kbit/s — réduire si l\'image saccade' });
    const bitrate = new Gtk.SpinButton({
        adjustment: new Gtk.Adjustment({ lower: 1000, upper: 20000, step_increment: 500 }),
        valign: Gtk.Align.CENTER,
    });
    settings.bind('bitrate', bitrate, 'value', Gio.SettingsBindFlags.DEFAULT);
    bitrateRow.add_suffix(bitrate);
    video.add(bitrateRow);
    video.add(switchRow(settings, 'show-pointer', 'Afficher le pointeur', null));
    page.add(video);

    const audio = new Adw.PreferencesGroup({ title: 'Son' });
    audio.add(switchRow(settings, 'audio', 'Envoyer le son à l\'écran',
        'Le son du PC est joué par le téléviseur'));
    page.add(audio);

    window.add(page);
}
