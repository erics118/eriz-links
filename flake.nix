{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-parts.url = "github:hercules-ci/flake-parts";
    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    inputs@{ flake-parts, ... }:
    flake-parts.lib.mkFlake { inherit inputs; } {
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];

      imports = [ inputs.treefmt-nix.flakeModule ];

      perSystem = { pkgs, config, ... }: {
        # the cli, run straight from source: node strips the types itself
        packages.eriz = pkgs.writeShellApplication {
          name = "eriz";
          runtimeInputs = [ pkgs.nodejs_26 ];
          text = ''exec node ${inputs.self}/cli/eriz.ts "$@"'';
        };

        devShells.default = pkgs.mkShell {
          packages = with pkgs; [
            config.treefmt.build.wrapper
            curl
            jq
            nodejs_26
            typescript-language-server
          ];
        };

        treefmt = {
          projectRootFile = "flake.nix";
          settings = {
            excludes = [
              "node_modules/**"
            ];
          };
          programs = {
            # prettier is driven by npm scripts and the editor, not treefmt, so
            # that nothing formats the same file twice with different settings
            nixfmt.enable = true;
          };
        };

        formatter = config.treefmt.build.wrapper;
      };
    };
}
