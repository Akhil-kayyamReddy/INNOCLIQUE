# Senoryx branding

The app serves all branding assets locally from `public/brand`. The sign-in page uses
the [Senoryx](https://senoryx.com/) homepage industrial photograph. The
[wordmark](https://senoryx.com/assets/brand/senoryx-wordmark-reverse.png),
[favicon](https://senoryx.com/assets/brand/favicon-32.png) and
[Apple touch icon](https://senoryx.com/assets/brand/apple-touch-icon.png)
come from the same site. The Archivo and Martian Mono web fonts are bundled with
their SIL Open Font Licenses. Those licenses cover the fonts only.

The shared palette and font declarations live in `public/styles.css`.
Use the dark navy surfaces, cyan highlights and lime primary actions from the
[site stylesheet](https://senoryx.com/assets/site.css). The whiteboard keeps
its light drawing surface for the existing pen colors.

## Upgrading

Run the normal database migrations through `018_senoryx_templates.sql`.
It replaces the original shared login email subject, SMS text and team
invitation subject only when those fields still match their original defaults.
Tenant templates and existing message history are preserved. Database roles,
calendar event identifiers and the `X-Innoclique-Signature` webhook header
stay compatible with existing installations.

## Preview checks

With a seeded development server on `127.0.0.1:3010` and Playwright with Chromium
available, run `node scripts/check-brand.mjs`. It checks the logo, loaded fonts,
page background and horizontal overflow on desktop and phone layouts. Set
`SCREEN_DIR` to save preview screenshots, or `PREVIEW_ORIGIN` to use a different
loopback port. Run `node scripts/check-roles.mjs` to check navigation for all
seven roles.
