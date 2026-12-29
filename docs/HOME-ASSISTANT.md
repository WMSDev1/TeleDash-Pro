# Home Assistant

If you run [Home Assistant](https://www.home-assistant.io/) at home, TeleDash Pro can show the
lights and switches you choose in a **Devices** panel on the TV: switch them on and off, and dim
the lights that can be dimmed.

You need the TeleDash Pro helper on the TV and Home Assistant on the same home network, reachable
at a plain `http://` address. Only lights and switches are supported so far.

## Connect

### 1. Make a user for the TV

In Home Assistant, as an administrator:

1. Open **Settings → People → Users** and choose **Add user**. (If you do not see **Users**, turn on
   advanced mode in your own profile.)
2. Give it a name such as `TV` and a password of its own.
3. Turn **Administrator** off and **Local access only** on.

Use a separate user, not your own. TeleDash Pro refuses to sign in as an administrator: a TV has no
need to be able to change your Home Assistant.

### 2. Keep Home Assistant's address the same

The TV remembers Home Assistant by its address on your network, for example `192.168.1.50`. Routers
hand out addresses and may change them after a restart, and then the TV can no longer find it. To
prevent that, open your router's settings, find Home Assistant in the list of connected devices and
**reserve** its address (routers also call this "static lease", "DHCP reservation" or "address
reservation").

If the address does change, sign in again on the setup page with the new one. Your chosen devices
are kept.

### 3. Sign in

1. On your phone, open the setup page (scan the QR code on the TV; see [SETUP.md](SETUP.md)) and go
   to **Home Assistant**.
2. Type the address as numbers: `192.168.1.50`, or `192.168.1.50:8123`. Names such as
   `homeassistant.local`, `https://` addresses and addresses outside your home network are not
   accepted.
3. Tap **Sign in with Home Assistant**. Home Assistant's own sign-in page opens. Sign in as the
   **TV's user**. If your phone already uses Home Assistant as you, do not continue as yourself:
   enter the TV user's name and password.
4. Home Assistant sends your phone back to the setup page. No password passes through TeleDash Pro.

### 4. Choose devices

Tick the lights and switches to have on the TV (up to 40). Give each a short name and, if you like,
a room, and put them in order with the arrows. Tap **Save devices**. **Show the Devices tile on the
TV** is ticked for you when you sign in.

The TV shows and controls the devices on this list and no others.

## Disconnect

Tap **Disconnect Home Assistant** on the setup page. The TV forgets the sign-in and asks Home
Assistant to cancel it. The Devices tile goes away; your list of devices is kept for next time.

If you no longer have the TV, or the setup page says Home Assistant did not confirm, delete the TV's
user in Home Assistant (**Settings → People → Users**). That ends its sign-in at once.

## What a stolen sign-in could do

The sign-in is kept in a file on the TV that only the TV's root user can read. It is never sent to
your phone or to the dashboard. But if someone did get hold of it (someone with root on your TV, or
someone able to watch the traffic on your network, since the connection is plain `http://`):

- They could control **every** device that an ordinary Home Assistant user can, not only the ones on
  the TV's list. That includes locks, garage doors and alarms, if you have them in Home Assistant.
  Home Assistant has no way to limit a user to some devices, so TeleDash Pro's list protects against
  mistakes, not against a thief.
- They could see the state of your devices, including who is at home if Home Assistant tracks that.
- They could **not** change Home Assistant's settings, users or add-ons, because the TV's user is not
  an administrator. With **Local access only** on, the sign-in is of no use from outside your home
  network.

If that is more than you want a TV to hold, do not connect it.

## Troubleshooting

| What you see | What to try |
|---|---|
| "That is a Home Assistant administrator" | You signed in as yourself. Sign in again as the TV's user, or turn **Administrator** off for it. |
| "Home Assistant did not answer" | Is Home Assistant running? Has its address changed? (See step 2 above.) |
| "no longer accepts this TV's sign-in" | The TV's user was changed or removed, or the TV was unused for 90 days. Sign in again. Until you do, the TV leaves Home Assistant alone, because Home Assistant can block an address after several failed sign-ins. |
| A device is grey on the TV | Home Assistant cannot reach it, or no longer has it. |
| A device is not in the list | Only lights and switches are listed. |
