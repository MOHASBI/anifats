#!/bin/sh
area='0,0,1920,720'
key='^[[:space:]]*touch_area[[:space:]]*='
mark='# mgu-render-id7-touch was: '
[ $# -gt 0 ] || set -- /var/opt/mgu-render/current/mgu-render.conf /var/opt/mgu-render/mgu-render.local.conf
for f in "$@"; do
    [ -f "$f" ] || continue
    if grep -q "$key" "$f"; then
        [ "$(grep "$key" "$f" | sed 's/[[:space:]]//g' | sort -u)" = "touch_area=$area" ] && continue
        if [ "${f##*/}" != mgu-render.conf ]; then
            # the local conf: its key lines go, the last one kept as a comment (once), the area appended
            old=$(grep "$key" "$f" | tail -n 1)
            grep -q "^$mark" "$f" && old='' || old="$mark$old"
            sed -i "/$key/d" "$f" && { [ -z "$old" ] || printf '\n%s' "$old"; printf '\ntouch_area = %s\n' "$area"; } >> "$f" || { echo "touch-guard: $f not changed" >&2; continue; }
        else
            sed -i "s/$key.*\$/touch_area = $area/" "$f" || { echo "touch-guard: $f not changed" >&2; continue; }
        fi
    elif [ "${f##*/}" = mgu-render.conf ]; then
        printf '\ntouch_area = %s\n' "$area" >> "$f" || { echo "touch-guard: $f not changed" >&2; continue; }
    else
        continue
    fi
    echo "touch-guard: touch_area set to $area in $f"
done
exit 0
