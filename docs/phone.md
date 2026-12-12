# Use it from your phone

Limeade only listens on this computer (`127.0.0.1`). To reach it from your phone, put it on your own private
network with [Tailscale](https://tailscale.com).

## Set it up

1. Install Tailscale on the computer and the phone, signed in to the same account.
2. On the computer: `tailscale serve --bg 8797`. It prints an address like `https://my-mac.tail1234.ts.net`.
3. Run `limeade phone my-mac.tail1234.ts.net`, so Limeade answers to that name (it adds it to
   `TRUSTED_HOSTS` in `limeade.env`).
4. Open that address on the phone and add it to the Home Screen.
5. Open it from the Home Screen and turn on notifications in Settings › Notifications. On iPhone,
   notifications only work once Limeade is on the Home Screen (Share › Add to Home Screen).

Anyone on your tailnet can open it, so keep the tailnet to your own devices.

## On the phone

Everything works the same as on the computer, laid out for a small screen:

- the Playground's side panels open as sheets;
- approvals and worker news arrive as notifications, and you can answer an approval from the notification;
- long threads open on their latest 40 messages, with **Show earlier messages** at the top.
