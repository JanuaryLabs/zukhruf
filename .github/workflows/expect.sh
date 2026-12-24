# The jobs of actions.yml source it. `expect <name> <got> <want>` fails the
# step when <got> is not <want>.
expect() { [ "$2" = "$3" ] || { echo "$1: got '$2', want '$3'" >&2; exit 1; }; }
