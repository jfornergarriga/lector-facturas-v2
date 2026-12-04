#!/bin/sh
set -eu
cd "$(dirname "$0")"

unset LECTOR_INSTALAR_DEPS LECTOR_NPM_CLI
version=v24.23.0
case "$(uname -s)" in
  Darwin) sistema=darwin ;;
  Linux) sistema=linux ;;
  *) sistema= ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arquitectura=x64 ;;
  arm64|aarch64) arquitectura=arm64 ;;
  *) arquitectura= ;;
esac
distribucion="node-$version-$sistema-$arquitectura"
runtime=".runtime/$distribucion"

if [ ! -x "$runtime/bin/node" ] || [ ! -f "$runtime/lib/node_modules/npm/bin/npm-cli.js" ]; then
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"; then
    exec node iniciar.mjs
  fi

  if [ -z "$sistema" ] || [ -z "$arquitectura" ]; then
    printf '%s\n' 'Instala Node.js 22 o posterior compatible con este equipo y vuelve a abrir el iniciador.'
    exit 1
  fi
  printf '%s' '¿Descargar Node.js y las dependencias de la aplicación? [s/N] '
  IFS= read -r respuesta || exit 0
  case "$respuesta" in
    s|S|si|Si|SI|sí|Sí|SÍ) ;;
    *) printf '%s\n' 'Instalación cancelada.'; exit 0 ;;
  esac

  mkdir -p .runtime
  archivo="$distribucion.tar.gz"
  sumas=".runtime/$version-SHASUMS256.txt"
  curl --fail --silent --show-error --location --proto '=https' "https://nodejs.org/dist/$version/$archivo" -o ".runtime/$archivo"
  curl --fail --silent --show-error --location --proto '=https' "https://nodejs.org/dist/$version/SHASUMS256.txt" -o "$sumas"
  esperado=$(awk -v archivo="$archivo" '$2 == archivo { print $1 }' "$sumas")
  if command -v sha256sum >/dev/null 2>&1; then
    obtenido=$(sha256sum ".runtime/$archivo" | awk '{ print $1 }')
  else
    obtenido=$(shasum -a 256 ".runtime/$archivo" | awk '{ print $1 }')
  fi
  if [ -z "$esperado" ] || [ "$obtenido" != "$esperado" ]; then
    printf '%s\n' 'No se pudo verificar el archivo descargado de Node.js.'
    exit 1
  fi
  tar -xzf ".runtime/$archivo" -C .runtime
  export LECTOR_INSTALAR_DEPS=1
fi

LECTOR_NPM_CLI="$PWD/$runtime/lib/node_modules/npm/bin/npm-cli.js"
export LECTOR_NPM_CLI
exec "$runtime/bin/node" iniciar.mjs
