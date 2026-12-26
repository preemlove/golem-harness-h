#!/bin/bash
# flint-farm.sh <x> <y> <z> [cycles] [stand_x] [stand_z] — the gravel-to-flint chore, automated.
# Loop: place gravel at the cell, dig it (shovel), collect the drop (gravel back or FLINT).
# Gravel is conserved except when it converts; run until pockets read all-flint.
set -euo pipefail

usage() {
  echo "usage: bash flint-farm.sh <x> <y> <z> [cycles] [stand_x] [stand_z]" >&2
  exit 1
}

is_int() {
  [[ "${1:-}" =~ ^-?[0-9]+$ ]]
}

is_pos_int() {
  [[ "${1:-}" =~ ^[1-9][0-9]*$ ]]
}

RAW_X="${1:-}"
RAW_Y="${2:-}"
RAW_Z="${3:-}"
if ! is_int "$RAW_X" || ! is_int "$RAW_Y" || ! is_int "$RAW_Z"; then
  usage
fi

X="$RAW_X"
Y="$RAW_Y"
Z="$RAW_Z"
N="${4:-80}"
SX="${5:-$((X + 2))}"
SZ="${6:-$Z}"

if ! is_pos_int "$N" || ! is_int "$SX" || ! is_int "$SZ"; then
  echo "[farm] invalid numeric argument: cycles must be >= 1; coordinates and stand-off must be integers" >&2
  exit 1
fi

API="${CTRL_API:-http://127.0.0.1:3000}"

api_get() {
  local path="$1"
  local body
  if ! body=$(curl -fsS --max-time 15 "${API}${path}"); then
    echo "[farm] HTTP request failed for ${path}" >&2
    return 1
  fi
  if [[ "$body" == *'"ok":false'* ]]; then
    echo "[farm] API error on ${path}: $body" >&2
    return 1
  fi
  printf '%s' "$body"
}

completed=0
for i in $(seq 1 "$N"); do
  # stand OFF the target cell first — you cannot place a block inside your own feet,
  # and /collect wanders you back onto it every cycle
  if ! api_get "/goto?x=${SX}&y=${Y}&z=${SZ}&range=0" > /dev/null; then
    echo "[farm] goto stand-off (${SX},${Y},${SZ}) failed on cycle ${i}/${N}; retrying in 1s" >&2
    sleep 1
    continue
  fi

  P=""
  if P=$(api_get "/placeitem?name=gravel&x=${X}&y=${Y}&z=${Z}"); then
    :
  else
    case "$P" in
      *'no gravel in inventory'*)
        echo "[farm] out of gravel after ${completed} cycles — conversion complete"
        break
        ;;
      *)
        echo "[farm] place failed on cycle ${i}/${N}: ${P:-no response}" >&2
        sleep 1
        continue
        ;;
    esac
  fi

  if ! api_get "/digat?x=${X}&y=${Y}&z=${Z}" > /dev/null; then
    echo "[farm] digat failed at (${X},${Y},${Z}) on cycle ${i}/${N}; retrying in 1s" >&2
    sleep 1
    continue
  fi

  sleep 0.4

  if ! api_get "/collect?radius=5" > /dev/null; then
    echo "[farm] collect failed on cycle ${i}/${N}; retrying in 1s" >&2
    sleep 1
    continue
  fi

  completed="$i"
done

if INV=$(api_get "/inventory"); then
  printf '%s\n' "$INV" | grep -oE '"(gravel|flint)","count":[0-9]+' | tr '\n' ' '
  echo
else
  echo "[farm] warning: could not read final /inventory" >&2
fi
