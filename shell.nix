{ pkgs ? import <nixpkgs> { } }:

let
  leoVersion = "4.5.0";
  # Leo is not packaged in nixpkgs; use the official prebuilt release binary.
  leoTarget =
    if pkgs.stdenv.hostPlatform.isDarwin && pkgs.stdenv.hostPlatform.isAarch64 then "aarch64-apple-darwin"
    else if pkgs.stdenv.hostPlatform.isDarwin then "x86_64-apple-darwin"
    else "x86_64-unknown-linux-gnu";
in
pkgs.mkShell {
  packages = with pkgs; [
    rustc
    cargo
    clippy
    rustfmt
    rust-analyzer
    pkg-config
    openssl
    sqlite
    git
    curl
    jq
    unzip
    python3
  ] ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isDarwin [ libiconv ];

  shellHook = ''
    export TOOLS_DIR="${toString ./.}/.tools"
    export PATH="$TOOLS_DIR/bin:$PATH"
    if ! "$TOOLS_DIR/bin/leo" --version 2>/dev/null | grep -q "${leoVersion}"; then
      echo "Fetching leo ${leoVersion} (${leoTarget}) into .tools/bin ..."
      mkdir -p "$TOOLS_DIR/bin"
      tmp="$(mktemp -d)"
      curl -fsSL -o "$tmp/leo.zip" \
        "https://github.com/ProvableHQ/leo/releases/download/leo-lang-v${leoVersion}/leo-lang-v${leoVersion}-${leoTarget}.zip"
      unzip -q -o "$tmp/leo.zip" -d "$tmp"
      install -m 755 "$(find "$tmp" -type f -name leo | head -n1)" "$TOOLS_DIR/bin/leo"
      rm -rf "$tmp"
    fi
  '';
}
