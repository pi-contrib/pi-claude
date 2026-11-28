{
  description = "pi-claude — Anthropic Claude Code CLI (claude) co-agent delegation for Pi";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };
  outputs =
    { nixpkgs, flake-utils, ... }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
      in
      {
        devShells.default = pkgs.mkShell {
          packages = [ pkgs.nodejs_22 ];
        };
        # Pack check needs no registry access; CI runs tsc, Biome, and tests after npm ci.
        checks.default =
          pkgs.runCommand "pi-claude-check"
            {
              nativeBuildInputs = [ pkgs.nodejs_22 ];
              src = ./.;
            }
            ''
              export HOME="$TMPDIR" npm_config_cache="$TMPDIR/npm-cache"
              cp -r "$src" work
              chmod -R u+w work
              cd work
              npm pack --dry-run
              touch "$out"
            '';
      }
    );
}
