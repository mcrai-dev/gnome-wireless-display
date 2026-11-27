# Wireless Display

Extension GNOME Shell pour projeter l'écran du PC sur un téléviseur ou un écran
**Miracast (Wi-Fi Display)**, par exemple un téléviseur Samsung, depuis une icône de
la barre du haut.

Compatible **GNOME Shell 43** (Debian 12). Testé sous **X11** avec un téléviseur
Samsung (QAQ80) et une carte Intel Wi-Fi (CNVi).

## Fonctionnement

1. L'extension recherche les écrans Miracast via la fonction Wi-Fi Direct de
   NetworkManager. Seuls les appareils Wi-Fi Display sont listés.
2. Un clic sur un écran lance `wfd-source.py`. Ce programme :
   - établit la liaison Wi-Fi Direct ;
   - ouvre la session RTSP Miracast sur le port 7236 ;
   - capture l'écran (`ximagesrc` sous X11, Mutter ScreenCast sous Wayland) ;
   - l'encode en H.264 (x264, OpenH264 ou NVENC) ;
   - l'envoie au téléviseur en MPEG-TS/RTP, avec le son AAC du PC si l'option est activée.
3. La connexion Wi-Fi habituelle reste active pendant la projection.

## Dépendances

```bash
sudo apt install python3-gi gir1.2-nm-1.0 gir1.2-gstreamer-1.0 \
  gir1.2-gst-plugins-base-1.0 gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly \
  gstreamer1.0-libav gstreamer1.0-x gstreamer1.0-pipewire
```

La carte Wi-Fi doit prendre en charge le Wi-Fi Direct. Pour le vérifier :
`nmcli device | grep wifi-p2p`.

## Installation

```bash
git clone https://github.com/mcrai-dev/gnome-wireless-display.git
cd gnome-wireless-display
make install
```

Sous X11, redémarrez GNOME Shell avec Alt+F2, `r`, Entrée. Sous Wayland, fermez la
session puis reconnectez-vous. Activez ensuite l'extension :

```bash
gnome-extensions enable wireless-display@mcrai-dev.github.io
```

## Utilisation

Cliquez sur l'icône d'écran dans la barre du haut :

- **Projeter sur CGP2** : connexion directe à l'écran favori (le dernier utilisé, marqué ★).
- **Écrans disponibles** : écrans Miracast détectés. Acceptez la connexion sur la TV si demandé.
- **Source** : écran principal, autre écran (1, 2, 3…), tout le bureau, ou **Étendre**.
- **Une fenêtre…** : projette une seule fenêtre, par exemple les diapositives.
- **Qualité** : Présentation (1080p 30 i/s, texte net), Vidéo (1080p 60 i/s),
  Wi-Fi faible (720p) ou Personnalisé.
- **Son** : sur la TV uniquement (le PC se tait), sur la TV et le PC, ou sur le PC uniquement.
- **Super+Alt+P** lance ou arrête la projection sur l'écran favori.

Pendant la projection, l'icône devient bleue. Les notifications sont masquées et la mise
en veille est bloquée. Si la liaison est coupée, l'extension refait jusqu'à 3 tentatives.

### Mode Étendre

- **Wayland** : GNOME crée un écran virtuel, que la TV affiche comme un second écran.
- **X11** : le pilote ne permet pas de créer un écran virtuel. Branchez un adaptateur HDMI
  « dummy », puis choisissez l'écran 2 (étendu) dans **Source**.

### Paramètres

| Paramètre | Défaut |
|---|---|
| Écran favori, connexion automatique | dernier écran utilisé, désactivée |
| Reconnexion automatique | activée (3 tentatives) |
| Raccourci clavier | `<Super><Alt>p` |
| Ne pas déranger / empêcher la veille | activés |
| Son | sur la TV uniquement |
| Profil de qualité, encodeur | Présentation, automatique |

## Ligne de commande

```bash
python3 wfd-source.py --peer 76:6D:FA:79:E1:05 --region 0,0,1920,1080 --audio tv
# Autres sources : --window-xid 0x3a00007 (X11), --window-id N ou --virtual (Wayland)
```

Le programme écrit une ligne JSON par changement d'état (`searching`, `connecting`,
`negotiating`, `streaming`, `paused`, `stopped`, `error`). L'extension enregistre
le journal détaillé dans `~/.cache/wireless-display/source.log`.

## Tests

```bash
make check   # syntaxe Python et schéma
make test    # session Miracast complète contre un faux récepteur local (tests/fake_sink.py)
```

## Dépannage

| Problème | Solution |
|---|---|
| « Wi-Fi Direct indisponible » | La carte ou le pilote ne prend pas en charge le P2P. |
| L'écran n'apparaît pas | Activez la fonction Screen Mirroring sur le téléviseur et laissez le menu ouvert quelques secondes. |
| « L'écran ne démarre pas la session Miracast » | Un pare-feu bloque peut-être le port TCP 7236. |
| Image saccadée | Baissez le débit, ou choisissez 720p dans les paramètres. |

## Licence

GPL-2.0-or-later
