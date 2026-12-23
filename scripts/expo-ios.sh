#!/bin/sh
# Builds the iOS app of an Expo project that has no ios folder of its own, for the hooks `agentlane up` writes.
# Run in the project's folder with a lane's variables:
#   expo-ios.sh key                             prints a key of what the app's native code is made from, or of a build made
#                                               from it, unless a package outside its copy changed while it was built
#   expo-ios.sh build <lane folder>             builds the app, or waits for the build of the same native code there is
#   expo-ios.sh leave <lane folder> <up's pid>  drops what that up, or one that is gone, came for with the lane
#   expo-ios.sh park <lane folder>              drops what the lane came for that isn't finished
#   expo-ios.sh stop <lane folder>              drops everything the lane came for
# A build is a folder in .expo/agentlane named by its key. It holds the copy of the project it is made from until it ends,
# then App.app or failed, and in for/ a link to each up that came for it. A build no lane is there for ends, and its folder
# goes. While a copy is made it is in new.<pid>, and the lane has a link to that too.
# Xcode keeps nothing of a build that is killed, and an agent may kill the command that started this one after two
# minutes. So the build runs in a session of its own.
set -eu

if [ -n "${AGENTLANE_EXPO_IOS_SETS-}" ]; then
  set -a
  eval "$AGENTLANE_EXPO_IOS_SETS"
  set +a
fi

tools=$(cd "$(dirname "$0")" && pwd -P)
project=$(pwd -P)
builds=$project/.expo/agentlane

die() {
  echo "error: $*" >&2
  exit 1
}

package_file() {
  node -p 'require.resolve(process.argv[1], { paths: [process.cwd()] })' "$1"
}

builders() {
  echo "${AGENTLANE_EXPO_IOS_XCODE-}, CocoaPods $(pod --version)"
}

take_copy() {
  for link in "$lane"/expo-ios/*; do
    case $(readlink "$link") in
      */new.*) if ! is_hook "${link##*/}"; then let_go "$link"; fi ;;
    esac
  done
  for left in "$builds"/new.* "$builds"/removed.*; do
    if ! is_hook "${left##*.}"; then rm -rf "${left:?}"; fi
  done
  new=$builds/new.$$
  trap drop_copy EXIT
  rm -rf "${new:?}"
  mkdir -p "$new" "$lane/expo-ios"
  ln -sfn "$new" "$lane/expo-ios/$$"
  node "$tools/expo-ios.mjs" copy "$new/app"
  key=$(node "$tools/expo-ios.mjs" key "$new/app" "$(builders)" "$lane")
}

drop_copy() {
  rm -rf "${new:?}"
  rm -f "$lane/expo-ios/$$"
}

alive() {
  kill -0 "$1" 2>/dev/null
}

# Whether process $1 runs this script, and isn't another that got the number of one which did.
is_hook() {
  ps -ww -o command= -p "$1" 2>/dev/null | grep -q 'expo-ios\.sh'
}

# What build $1 is called in the list of processes, where ps may write the letters of its path in another way.
name_of() {
  echo "${1##*/}.$(printf %s "$1" | cksum | tr ' ' .)"
}

# The process groups that build $1.
workers() {
  # shellcheck disable=SC2009
  ps -Aww -o pgid= -o command= | NAME=$(name_of "$1") awk 'index($0, "expo-ios.sh work " ENVIRON["NAME"] " ") { print $1 }' | sort -u
}

finished() {
  [ -d "$1/App.app" ] || [ -e "$1/failed" ]
}

wanted() {
  for link in "$1"/for/*; do
    if [ "$(readlink "$(readlink "$link" || echo gone)")" = "$1" ]; then return 0; fi
  done
  return 1
}

stop_workers() {
  for signal in TERM KILL; do
    for group in $(workers "$1"); do
      kill -"$signal" "-$group" 2>/dev/null || true
      for _ in 1 2 3 4 5 6 7 8 9 10; do
        if ! alive "-$group"; then break; fi
        sleep 1
      done
    done
  done
}

# A build leaves its place in one step, so nobody who comes for it takes an app that is half removed.
remove_build() {
  removed=${1%/*}/removed.$$
  if [ -e "$removed" ]; then rm -rf "${removed:?}"; fi
  mv "$1" "$removed" 2>/dev/null || return 0
  rm -rf "${removed:?}"
}

end_unwanted() {
  case $1 in
    */new.* | */removed.*) if is_hook "${1##*.}"; then return 0; fi ;;
  esac
  if wanted "$1"; then return 0; fi
  stop_workers "$1"
  if ! wanted "$1"; then remove_build "$1"; fi
}

let_go() {
  came_for=$(readlink "$1") || return 0
  rm -f "${1:?}"
  end_unwanted "$came_for"
}

# Expo's developer menu opens over an app at its first launch, unless the app's Info.plist says otherwise.
keep_dev_menu_closed() {
  for plist in ios/*/Info.plist; do
    for setting in IsOnboardingFinished:true ShowsAtLaunch:false ShowFloatingActionButton:false; do
      name=EXDevMenu${setting%:*}
      if ! plutil -extract "$name" raw -o - "$plist" >/dev/null 2>&1; then
        plutil -insert "$name" -bool "${setting#*:}" "$plist"
      fi
    done
  done
}

# For a build that ended or went while this hook waited for it, as when another up had just found it unwanted.
start_over() {
  if [ -n "$started_over" ] || [ ! -L "$mine" ]; then
    die "the iOS build was ended before it was done, as when its lane is released. Run up again to build the app"
  fi
  end_unwanted "$build"
  exec sh "$tools/expo-ios.sh" build "$lane" again
}

drop_working_files() {
  rm -rf "${build:?}/work" "${build:?}/xcode" "${build:?}/home" "${build:?}/built.app"
}

# The copy has the project's env files, so it goes with the build it was made for, whoever still comes for the app.
end_build() {
  if [ "$1" = 0 ]; then
    if node "$tools/expo-ios.mjs" same "$build/app" "$(builders)" 2>"$build/changed"; then rm "$build/changed"; fi
    mv "$build/built.app" "$build/App.app"
  else
    echo "$1" >"$build/code"
    mv "$build/code" "$build/failed"
  fi
  drop_working_files
  rm -rf "${build:?}/app" "${build:?}/made-from.json"
}

# Expo's prebuild writes to package.json and app.json as well as to ios, so it runs on a copy of the copy.
make_app() {
  mkdir "$build/home"
  node "$tools/expo-ios.mjs" clone "$build/app" "$build/work"
  expo=$(package_file expo/bin/cli)
  menu=$(package_file expo-dev-client/package.json 2>/dev/null) || menu=
  cd "$build/work"
  # Expo names an app that has no bundle id after the Expo account signed in on this Mac, unless it finds none.
  CI=1 __UNSAFE_EXPO_HOME_DIRECTORY="$build/home" node "$expo" prebuild --platform ios --no-install ||
    die "Expo's prebuild failed on the copy of $project that up builds from. If the error above names a file the project has, a config plugin reads it from outside that folder, or git ignores it"
  if [ -n "$menu" ]; then keep_dev_menu_closed; fi
  cd ios
  pod install || pod install --repo-update
  workspace=$(find . -maxdepth 1 -name '*.xcworkspace')
  [ -d "$workspace" ] || die "Expo's prebuild made no Xcode workspace"
  scheme=$(basename "$workspace" .xcworkspace)
  xcodebuild \
    -workspace "$build/work/ios/$scheme.xcworkspace" \
    -scheme "$scheme" \
    -configuration Debug \
    -sdk iphonesimulator \
    -destination "platform=iOS Simulator,id=$AGENTLANE_DEVICE" \
    -derivedDataPath "$build/xcode" \
    -quiet \
    COMPILER_INDEX_STORE_ENABLE=NO \
    build
  mv "$build/xcode/Build/Products/Debug-iphonesimulator/$scheme.app" "$build/built.app"
}

usage="usage: expo-ios.sh key | build <lane folder> | leave <lane folder> <up's pid> | park <lane folder> | stop <lane folder>"

case ${1-} in
  key)
    lane=${AGENTLANE_LOGS:-$builds/new.$$}
    built=${AGENTLANE_EXPO_IOS_BUILT-}
    if [ -z "$built" ]; then
      take_copy
    else
      key=${built##*/}
      [ -d "$built/App.app" ] || die "the iOS build $key is gone"
      if [ -e "$built/changed" ]; then
        cat "$built/changed" >&2
        exit 1
      fi
    fi
    echo "$key"
    ;;

  build)
    lane=${2:?"$usage"}
    started_over=${3-}
    up=${AGENTLANE_EXPO_IOS_UP:-$PPID}
    mine=$lane/expo-ios/$up
    [ "${AGENTLANE_PLATFORM-}" = ios ] ||
      die "this hook builds only the iOS app: add a build for ${AGENTLANE_PLATFORM-another platform} to hooks.build in agentlane.json"
    trap 'let_go "$mine"; exit 130' INT
    take_copy
    build=$builds/$key
    if [ ! -e "$build" ]; then node "$tools/expo-ios.mjs" steady "$new/app"; fi
    ln -sfn "$build" "$mine"
    link_to_me=for/$(basename "$lane").$up
    if [ ! -e "$build" ]; then
      mkdir "$new/for"
      ln -s "$mine" "$new/$link_to_me"
      : >"$new/worker.0"
      # A rename fails where there is a folder with files in it, so of two that come at once one makes the build.
      node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$new" "$build" 2>/dev/null || true
    fi
    drop_copy
    ln -sfn "$mine" "$build/$link_to_me" 2>/dev/null || start_over
    for other in "$lane"/expo-ios/*; do
      if [ "$other" != "$mine" ] && ! alive "${other##*/}"; then let_go "$other"; fi
    done
    for other in "$builds"/*; do end_unwanted "$other"; done

    if finished "$build" || [ -n "$(workers "$build")" ]; then
      echo "waiting for the iOS build of this native code that an earlier up started"
    else
      node -e '
        const { spawn } = require("node:child_process");
        const [build, name, script] = process.argv.slice(1);
        spawn("sh", [script, "work", name, build], { detached: true, stdio: "ignore" }).unref();
      ' "$build" "$(name_of "$build")" "$tools/expo-ios.sh"
    fi
    echo "the build writes its output to $build/log"
    until finished "$build"; do
      if [ -z "$(workers "$build")" ] && ! finished "$build"; then start_over; fi
      sleep 1
    done
    cat "$build/log" 2>/dev/null || start_over
    if [ -e "$build/failed" ]; then exit "$(cat "$build/failed")"; fi
    ;;

  work)
    build=${3:?"$usage"}
    trap 'exit 143' TERM
    for mark in "$build"/worker.*; do last=${mark##*.}; done
    if workers "$build" | grep -qx "$last"; then exit; fi
    mv "$mark" "$build/worker.$$" 2>/dev/null || exit 0
    if finished "$build"; then exit; fi
    drop_working_files
    set +e
    (
      set -e
      make_app
    ) >"$build/log" 2>&1
    end_build $?
    ;;

  leave)
    lane=${2:?"$usage"}
    up=${3:?"$usage"}
    if [ -e "$lane/expo-ios/$up/failed" ]; then
      failed=$(readlink "$lane/expo-ios/$up")
      stop_workers "$failed"
      remove_build "$failed"
    fi
    for link in "$lane"/expo-ios/*; do
      if [ "${link##*/}" = "$up" ] || ! alive "${link##*/}"; then let_go "$link"; fi
    done
    ;;

  park | stop)
    lane=${2:?"$usage"}
    for link in "$lane"/expo-ios/*; do
      if [ "$1" = stop ] || ! finished "$link"; then let_go "$link"; fi
    done
    ;;

  *) die "$usage" ;;
esac
