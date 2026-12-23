# Fox Gear JB (GitHub Pages)

Static PS5 browser jailbreak page for supported 14.xx firmwares. Host this folder
as the root of a GitHub Pages site (or any static HTTPS host) and open the site
URL in the PS5 browser.

- `index.html` bootstraps `src/main.js`, which loads the chain in order.
- `elfldr.elf` must stay at the site root (fetched by the native stage).
- After jailbreak success, `src/main.js` loads `pldmgr.elf` from the site root
  via `GET http://127.0.0.1:9021/?uri=<site-url>/pldmgr.elf` so Payload Manager
  starts automatically. If the browser blocks the loopback HTTP request (mixed
  content), send `pldmgr.elf` manually to port 9021 on the PS5:

  ```
  python3 payload_sender.py 127.0.0.1 9021 pldmgr.elf      # on-console
  python3 payload_sender.py <ps5-ip> 9021 pldmgr.elf       # from a PC/phone
  ```

- Payload Manager dashboard: `http://127.0.0.1:8084` on the PS5.
- This is a static copy: no server-side `/pldmgr-autoload` relay and no `/beacon/*`
  log capture. Probe telemetry is off by default (`src/webkit/arw.js`).
