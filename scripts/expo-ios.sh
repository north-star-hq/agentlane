#!/bin/sh
# Builds the iOS app of an Expo project that has no ios folder of its own, for the hooks `agentlane up` writes.
# Run in the project's folder with a lane's variables:
#   expo-ios.sh key                   prints what the app's native code depends on
#   expo-ios.sh build <lane folder>   builds it for the lane's simulator into .expo/agentlane/App.app
#   expo-ios.sh stop <lane folder>    ends a build that was left running, and removes what it made
# Xcode keeps nothing of a build that is killed, and an agent may kill the command that started this one after two
# minutes. So the build runs in a session of its own, and the next `expo-ios.sh build` for the lane waits for it.
set -eu

out=.expo/agentlane
app=$out/App.app

die() {
  echo "error: $*" >&2
  exit 1
}

package_file() {
  node -p 'require.resolve(process.argv[1], { paths: [process.cwd()] })' "$1"
}

native_key() {
  sources=$(node "$(package_file expo/bin/fingerprint)" fingerprint:generate --platform ios)
  hash=$(printf '%s' "$sources" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).hash')
  if [ -z "$hash" ] || [ "$hash" = undefined ]; then die "Expo's fingerprint gave no hash"; fi
  echo "$hash cocoapods $(pod --version) script $(cksum <"$0" | cut -d ' ' -f 1)"
}

# Expo's developer menu opens over an app at its first launch, unless the app's Info.plist says otherwise.
keep_dev_menu_closed() {
  for plist in "$work"/ios/*/Info.plist; do
    for setting in IsOnboardingFinished:true ShowsAtLaunch:false ShowFloatingActionButton:false; do
      name=EXDevMenu${setting%:*}
      if ! plutil -extract "$name" raw -o - "$plist" >/dev/null 2>&1; then
        plutil -insert "$name" -bool "${setting#*:}" "$plist"
      fi
    done
  done
}

# Expo's prebuild writes to package.json and app.json as well as to ios, so it runs on a copy.
generate() {
  rm -rf "$work"
  mkdir -p "$work" "$state/home"
  # shellcheck disable=SC2016
  find . -mindepth 1 -maxdepth 1 \
    ! -name node_modules ! -name .expo ! -name .git ! -name android ! -name ios \
    -exec sh -c 'cp -R "$@" "$0"' "$work" {} +
  expo=$(package_file expo/bin/cli)
  # Expo names an app that has no bundle id after the Expo account signed in on this Mac, unless it finds none.
  (cd "$work" && CI=1 __UNSAFE_EXPO_HOME_DIRECTORY="$state/home" node "$expo" prebuild --platform ios --no-install)
  if package_file expo-dev-client/package.json >/dev/null 2>&1; then keep_dev_menu_closed; fi
  cd "$work/ios"
  if ! pod install; then pod install --repo-update; fi
  cd "$project"
}

compile() {
  workspace=$(find "$work/ios" -maxdepth 1 -name '*.xcworkspace')
  [ -d "$workspace" ] || die "Expo's prebuild made no Xcode workspace"
  scheme=$(basename "$workspace" .xcworkspace)
  xcodebuild \
    -workspace "$workspace" \
    -scheme "$scheme" \
    -configuration Debug \
    -sdk iphonesimulator \
    -destination "platform=iOS Simulator,id=$AGENTLANE_DEVICE" \
    -derivedDataPath "$state/xcode" \
    -quiet \
    COMPILER_INDEX_STORE_ENABLE=NO \
    build
  mv "$state/xcode/Build/Products/Debug-iphonesimulator/$scheme.app" "$app"
}

make_app() {
  mkdir -p "$out"
  rm -rf "$app"
  key=$(cat "$state/key")
  if [ -z "$key" ] || [ "$(cat "$work/ios/.agentlane" 2>/dev/null)" != "$key" ]; then
    generate
    printf '%s' "$key" >"$work/ios/.agentlane"
  fi
  compile
}

running() {
  pid=$(cat "$state/pid" 2>/dev/null) && ps -ww -o command= -p "$pid" | grep -qF "expo-ios.sh work $lane"
}

start() {
  mkdir -p "$state"
  rm -f "$state/code"
  printf '%s' "$1" >"$state/key"
  printf '%s' "$project" >"$state/project"
  PID_FILE="$state/pid" node -e '
    const { spawn } = require("node:child_process");
    const worker = spawn("sh", process.argv.slice(1), { detached: true, stdio: ["ignore", "inherit", "inherit"] });
    require("node:fs").writeFileSync(process.env.PID_FILE, String(worker.pid));
    worker.unref();
  ' "$0" work "$lane"
}

wait_for_build() {
  while [ ! -e "$state/code" ] && running; do sleep 1; done
}

stop() {
  if running; then kill -TERM "-$pid"; fi
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if ! running; then break; fi
    sleep 1
  done
  if running; then kill -KILL "-$pid"; fi
  if [ -e "$state/project" ] && cd "$(cat "$state/project")" 2>/dev/null; then remove "$work"; fi
  remove "$state"
}

# Compilers that outlive xcodebuild for a moment may still write there.
remove() {
  if ! rm -rf "$1"; then
    sleep 3
    rm -rf "$1"
  fi
}

usage="usage: expo-ios.sh key | build <lane folder> | stop <lane folder>"
if [ "${1-}" = key ]; then
  native_key
  exit
fi
lane=${2:?"$usage"}
project=$PWD
state=${lane:?}/expo-ios
work=$out/build-$(basename "$lane")

case $1 in
  build)
    [ "${AGENTLANE_PLATFORM-}" = ios ] ||
      die "this hook builds only the iOS app: add a build for ${AGENTLANE_PLATFORM-another platform} to hooks.build in agentlane.json"
    trap 'stop; exit 130' INT
    key=$(native_key) || key=
    if running || [ -e "$state/code" ]; then
      echo "waiting for the iOS build that an earlier up started for this lane"
      wait_for_build
    fi
    if [ ! -e "$state/code" ] || [ "$(cat "$state/key")" != "$key" ]; then start "$key"; fi
    wait_for_build
    [ -e "$state/code" ] || die "the iOS build was killed"
    code=$(cat "$state/code")
    rm -rf "$state"
    exit "$code"
    ;;
  work)
    trap 'exit 143' TERM
    set +e
    (
      set -e
      make_app
    )
    code=$?
    rm -rf "$work" "${state:?}/xcode" "${state:?}/home"
    echo "$code" >"$state/code"
    ;;
  stop) stop ;;
  *) die "$usage" ;;
esac
