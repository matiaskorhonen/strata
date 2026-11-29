#!/bin/sh
# Writes the commands for a release's interactive Ruby to /usr/local/bin, for
# rubies/Dockerfile: <command>-<version>, and irb-<version> for a release from
# before irb, which says what it's running instead.
#
#   repl.sh <version> <command> <script>   (command and script empty: none)
set -eu
version=$1 command=$2 script=$3
bin=/usr/local/bin
prefix=/opt/ruby/$version

[ -n "$command" ] || exit 0
test -f "$prefix/$script"

# Run with the release's own ruby: 1.6.8's bin/irb starts `env ruby`.
cat > "$bin/$command-$version" <<EOF
#!/bin/sh
exec $prefix/bin/ruby $prefix/$script "\$@"
EOF
chmod 755 "$bin/$command-$version"

[ "$command" != irb ] || exit 0
cat > "$bin/irb-$version" <<EOF
#!/bin/sh
echo "Ruby $version has no irb: this is $command-$version, its $script." >&2
exec $bin/$command-$version "\$@"
EOF
chmod 755 "$bin/irb-$version"
