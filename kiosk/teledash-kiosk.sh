#!/bin/sh
# TeleDash Pro kiosk: watches which app is in front, logs it for the daily tile order, and (when
# kiosk.conf says ENABLED=1) makes Home on the remote return to the TeleDash dashboard.
# Started by system/start.sh (pid in $DATA/kiosk.pid, log in /tmp/teledash-kiosk.log).
#   sh teledash-kiosk.sh boot   at power-on: mark the boot in the usage log and, if enabled, keep
#                               putting the dashboard in front while the TV starts up
#   sh teledash-kiosk.sh        after a restart: just watch
# - Waking from Quick Start+ is not a boot: the TV resumes on its last input (often an HDMI port with
#   "No Signal"). So the kiosk also watches the power state, and when the TV comes back to Active from
#   standby it does the same as at boot. Screen Off -> Active (the picture switched back on) is not a wake.
# - The usage log is written whether or not the Home button is taken over: tiles are "ordered by
#   use" with the default settings too. With ENABLED=0 nothing is ever launched.
# - Home returns to the dashboard DELAY seconds after LG's home appears, except in "LG mode",
#   which the app's All apps tile turns on (/tmp/teledash-lgmode) and any other app turns off.
# - kiosk.conf is re-read on every Home press, so a changed DELAY or ENABLED applies at once.
# - It also watches the helper service: when the helper stops answering for WATCH_MISSES checks in a
#   row, it restarts the helper alone (start.sh server). Found on a webOS 4 TV, where the helper's
#   old Node froze for good while starting curl, so the tiles' logos and the weather disappeared.
APP=com.teledashpro.dashboard
HOME_APP=com.webos.app.home
DATA=${TELEDASH_DATA:-/home/root/teledash}
TMPD=${TELEDASH_TMP:-/tmp}
CONF=$DATA/kiosk.conf
OFF=$DATA/kiosk-off              # hard off switch: if this file exists, nothing is ever launched
LGMODE=$TMPD/teledash-lgmode     # written by the All apps tile
USAGE=$DATA/usage.log            # "<unix seconds> <appId>" per foreground change; read by the app
BRAKE=5                          # never bounce twice within this many seconds
HERE=$(cd "$(dirname "$0")" && pwd -P)   # start.sh sits beside this script
PORT=${TELEDASH_PORT:-8770}
WATCH_SECS=${TELEDASH_WATCHDOG_SECS:-60} # how often the helper is checked
WATCH_MISSES=3                   # unanswered checks in a row before the helper is restarted
LAST=0

# Value of KEY=... in kiosk.conf, read rather than sourced so the file can never run code.
conf_value() {
  sed -n "s/^$1=//p" "$CONF" 2>/dev/null | tail -n 1 | tr -d "\"' \r"
}

# Sets ENABLED (1 or not) and DELAY (whole seconds, 0-30, default 1).
read_conf() {
  ENABLED=$(conf_value ENABLED)
  DELAY=$(conf_value DELAY)
  case "$DELAY" in
    ''|*[!0-9]*) DELAY=1 ;;
    ???*) DELAY=30 ;;
  esac
  [ "$DELAY" -gt 30 ] && DELAY=30
}

front() {
  luna-send -n 1 luna://com.webos.service.applicationmanager/getForegroundAppInfo '{}' 2>/dev/null |
    sed -n 's/.*"appId": *"\([^"]*\)".*/\1/p'
}

launch() {
  [ -e "$OFF" ] && return
  luna-send -n 1 luna://com.webos.service.applicationmanager/launch "{\"id\":\"$APP\"}" >/dev/null 2>&1
}

# Boot phase: the TV may not be ready yet, and it may switch to the last input (e.g. HDMI 1)
# after we launch. Keep launching once a second until the dashboard has held the front for
# 5 seconds in a row, for at most 90 seconds.
boot_settle() {
  i=0; ok=0
  while [ $i -lt 90 ]; do
    [ -e "$OFF" ] && return
    f=$(front)
    if [ "$f" = "$APP" ]; then
      ok=$((ok + 1))
      [ $ok -ge 5 ] && { echo "$(date +%T)  boot: dashboard is in front"; return; }
    else
      ok=0
      echo "$(date +%T)  boot: front is '${f:-nothing yet}', launching dashboard"
      launch
    fi
    sleep 1; i=$((i + 1))
  done
  echo "$(date +%T)  boot: gave up after 90 seconds"
}

# Power-on from Quick Start+: watch the power state and treat standby -> Active like a boot. Runs in
# the background as a child of this script, so start.sh's stop (which takes every descendant) ends it.
# Every change is logged, so the state names this TV uses show up in the kiosk log.
watch_power() {
  while true; do
    was=""
    luna-send -i luna://com.webos.service.tvpower/power/getPowerState '{"subscribe":true}' 2>/dev/null |
    while read -r line; do
      st=$(echo "$line" | sed -n 's/.*"state": *"\([^"]*\)".*/\1/p')
      [ -z "$st" ] && continue
      [ "$st" = "$was" ] && continue
      echo "$(date +%T)  power: ${was:-start} -> $st"
      if [ "$st" = Active ] && [ -n "$was" ] && [ "$was" != "Screen Off" ]; then
        echo "$(date +%s) boot" >> "$USAGE"     # the TV was off: that time is not the last app's
        read_conf
        if [ "$ENABLED" = 1 ]; then boot_settle; else echo "            woke up; not launching (ENABLED=0)"; fi
      fi
      was=$st
    done
    sleep 5                      # the subscription ended: subscribe again
  done
}

# Does the helper answer at all? Any answer within 10 seconds counts. The TV's curl where it has
# one, else BusyBox wget.
helper_answers() {
  if command -v curl >/dev/null 2>&1; then
    curl -s -m 10 -o /dev/null "http://127.0.0.1:$PORT/health" </dev/null
  else
    wget -q -T 10 -O /dev/null "http://127.0.0.1:$PORT/health" </dev/null
  fi
}

# Restarts a helper that stopped answering. Not affected by kiosk-off: that switch is about
# launching apps. A child of this script, so start.sh's stop ends it with the rest of the kiosk.
# Three misses in a row (3 minutes), so a helper that is merely slow after a wake is left alone.
watch_helper() {
  miss=0
  while true; do
    sleep "$WATCH_SECS"
    if helper_answers; then miss=0; continue; fi
    miss=$((miss + 1))
    echo "$(date +%T)  helper: no answer ($miss of $WATCH_MISSES)"
    if [ $miss -ge $WATCH_MISSES ]; then
      echo "$(date +%T)  helper: restarting it"
      sh "$HERE/start.sh" server </dev/null 2>&1
      miss=0
    fi
  done
}

read_conf
[ "$ENABLED" = 1 ] || echo "$(date +%T)  Home button not taken over (ENABLED=0): only logging app use"
watch_power &
watch_helper &

# Keep the usage log to its last 6000 lines (roughly months of normal use). At power-on, mark the
# boot so the app does not count the time the TV was off as time in the last app; a restart (a
# settings change) is not a boot and must not cut the current app's time short.
if [ -f "$USAGE" ]; then tail -n 6000 "$USAGE" > "$USAGE.tmp" && mv "$USAGE.tmp" "$USAGE"; fi
if [ "$1" = boot ]; then
  echo "$(date +%s) boot" >> "$USAGE"
  [ "$ENABLED" = 1 ] && boot_settle
fi

while true; do
  prev=""
  luna-send -i luna://com.webos.service.applicationmanager/getForegroundAppInfo '{"subscribe":true}' 2>/dev/null |
  while read -r line; do
    cur=$(echo "$line" | sed -n 's/.*"appId": *"\([^"]*\)".*/\1/p')
    [ -z "$cur" ] && continue
    echo "$(date +%T)  ${prev:-start} -> $cur"
    [ "$cur" != "$prev" ] && echo "$(date +%s) $cur" >> "$USAGE"
    if [ "$cur" = "$HOME_APP" ]; then
      read_conf
      if [ "$ENABLED" != 1 ]; then
        echo "            Home button not taken over (ENABLED=0), leaving it"
      elif [ -e "$LGMODE" ]; then
        echo "            LG mode, staying"
      elif [ $(( $(date +%s) - LAST )) -lt $BRAKE ]; then
        echo "            just bounced, leaving it (safety brake)"
      else
        sleep "$DELAY"
        if [ "$(front)" = "$HOME_APP" ]; then
          echo "            bounce to dashboard (after ${DELAY}s)"
          LAST=$(date +%s)
          launch
        fi
      fi
    elif [ -e "$LGMODE" ]; then
      rm -f "$LGMODE"
      echo "            LG mode off"
    fi
    prev=$cur
  done
  sleep 5                        # the subscription ended (luna-send restarted?): subscribe again
done
