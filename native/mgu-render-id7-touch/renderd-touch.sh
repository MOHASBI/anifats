#!/bin/sh
set -f
AREA=0,0,1920,720
B='/var/opt/idrive7-renderd/current/mgu-renderd -s socket_path=/run/mgu-renderd/renderd.sock -s socket_group=tm_oap_app -s embed_marker=/run/mgu-renderd-hmi/hmi-template'
f=${1:-$(systemctl show -p FragmentPath --value idrive7-renderd.service 2>/dev/null)}
cmd=$(sed -n 's/^ExecStart[[:space:]]*=[[:space:]]*[-@+!:]*//p' "${f:-/etc/systemd/system/idrive7-renderd.service}" 2>/dev/null | grep 'mgu-renderd' | tail -n 1)
case "$cmd" in *[!A-Za-z0-9\ _./=:,@+-]*) cmd= ;; esac
case "$cmd" in
    /var/opt/idrive7-renderd/*mgu-renderd*) ;;
    *) echo "renderd-touch: the unit's command (${f:-no unit file}) not used, idrive7-renderd 2.1.19's instead" >&2; cmd=$B ;;
esac
[ -n "$DRY_RUN" ] && { echo $cmd -s touch_area=$AREA; exit 0; }
exec $cmd -s touch_area=$AREA
