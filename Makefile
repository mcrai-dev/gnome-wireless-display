UUID = wireless-display@mcrai-dev.github.io
DEST = $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
FILES = metadata.json extension.js prefs.js stylesheet.css wfd-source.py

.PHONY: install uninstall pack check test

install:
	glib-compile-schemas schemas
	mkdir -p $(DEST)/schemas
	cp $(FILES) $(DEST)/
	cp schemas/*.xml schemas/gschemas.compiled $(DEST)/schemas/
	@echo "Installé. Sous X11 : Alt+F2, r, Entrée. Puis : gnome-extensions enable $(UUID)"

uninstall:
	rm -rf $(DEST)

pack:
	gnome-extensions pack --force --extra-source=wfd-source.py .

check:
	python3 -m py_compile wfd-source.py tests/fake_sink.py
	glib-compile-schemas --strict --dry-run schemas

test:
	tests/run_local.sh --audio none
