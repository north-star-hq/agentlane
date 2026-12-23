#!/bin/sh
# Builds the iOS app of an Expo project that has no ios folder of its own, for the hooks `agentlane up` writes.
# Run in the project's folder with a lane's variables:
#   expo-ios.sh key                 prints what the app's native code depends on
#   expo-ios.sh build <lane folder>   builds it for the lane's simulator into .expo/agentlane/App.app
# A build that was killed goes on from where it stopped at the next one for the same lane.
set -eu

out=.expo/agentlane
work=$out/build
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
  echo "$hash cocoapods $(pod --version)"
}

# Whether what an earlier up started still runs, as when only that up was killed.
still_running() {
  before=$(cat "$derived/pid" 2>/dev/null) || before=
  if [ -n "$before" ] && ps -o command= -p "$before" | grep -qF "expo-ios.sh build $lane"; then return; fi
  pgrep -f -- "-derivedDataPath $derived/" >/dev/null
}

# Expo's prebuild writes to package.json and app.json as well as to ios, so it runs on a copy.
generate() {
  mkdir -p "$work" "$derived/home"
  rsync -a --delete \
    --exclude=/node_modules --exclude=/.expo --exclude=/.git --exclude=/android --exclude=/ios \
    ./ "$work/"
  if ! rm -rf "$work/ios"; then
    sleep 2
    rm -rf "$work/ios"
  fi
  # Expo names an app that has no bundle id after the Expo account signed in on this Mac, unless it finds none.
  (cd "$work" && CI=1 __UNSAFE_EXPO_HOME_DIRECTORY="$derived/home" node "$expo" prebuild --platform ios --no-install)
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
    -derivedDataPath "$derived/xcode" \
    -quiet \
    COMPILER_INDEX_STORE_ENABLE=NO \
    build
  mv "$derived/xcode/Build/Products/Debug-iphonesimulator/$scheme.app" "$app"
}

build() {
  [ "${AGENTLANE_PLATFORM-}" = ios ] ||
    die "this hook builds only the iOS app: add a build for ${AGENTLANE_PLATFORM-another platform} to hooks.build in agentlane.json"
  expo=$(package_file expo/bin/cli)
  waited=
  while still_running; do
    [ -n "$waited" ] || echo "waiting for the iOS build that an earlier up left running for this lane"
    waited=yes
    sleep 1
  done
  mkdir -p "$out" "$derived"
  echo $$ >"$derived/pid"
  key=$(native_key) || key=
  if [ -n "$waited" ] && [ -n "$key" ] && [ -d "$app" ] && [ "$(cat "$out/App.key" 2>/dev/null)" = "$key" ]; then return; fi
  rm -rf "$app"
  if [ -z "$key" ] || [ "$(cat "$work/ios/.agentlane" 2>/dev/null)" != "$key" ]; then
    generate
    printf '%s' "$key" >"$work/ios/.agentlane"
  fi
  compile
  printf '%s' "$key" >"$out/App.key"
}

case ${1-} in
  key) native_key ;;
  build)
    lane=${2:?the folder of the lane}
    project=$PWD
    derived=$lane/expo-ios
    set +e
    (
      set -e
      build
    )
    code=$?
    rm -rf "$work" "$derived"
    exit "$code"
    ;;
  *) die "usage: expo-ios.sh key | build <lane folder>" ;;
esac
