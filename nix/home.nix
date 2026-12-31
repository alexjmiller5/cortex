# home-manager module: the `cortex` CLI for agents on any machine, pointed at
# a Cortex server by CORTEX_URL. The server itself is the nix-darwin module.
self:
{ config, lib, pkgs, ... }:

let
  cfg = config.programs.cortex;
  proxyHeadersCommand = builtins.toJSON cfg.proxyHeadersCommand;
in
{
  options.programs.cortex = {
    enable = lib.mkEnableOption "the Cortex CLI";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      description = "The Cortex package; only its `cortex` command goes on PATH.";
    };

    url = lib.mkOption {
      type = lib.types.str;
      description = ''
        Origin of the Cortex server, exported as CORTEX_URL. Review links
        are built from it, so use the name the reviewer's browser reaches.
      '';
      example = "http://host.example.ts.net:7071";
    };

    proxyHeadersCommand = lib.mkOption {
      type = lib.types.nullOr (lib.types.nonEmptyListOf lib.types.str);
      default = null;
      description = ''
        Non-secret argv for the command that returns request headers as JSON.
        Exported as CORTEX_PROXY_HEADERS_COMMAND. Cortex executes it directly.
      '';
      example = [ "/path/to/credential-helper" "headers" ];
    };

    closeHook = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Shell command `cortex close` runs after closing, exported as CORTEX_CLOSE_HOOK. It sees CORTEX_REVIEW_ID.";
    };

    replyToCommand = lib.mkOption {
      type = lib.types.nullOr (lib.types.nonEmptyListOf lib.types.str);
      default = null;
      description = ''
        Argv of a command whose first output line names the publishing
        conversation. `cortex publish` stores it with the review and the server
        sends it back when the review is finished. Exported as
        CORTEX_REPLY_TO_COMMAND; CORTEX_REPLY_TO, when set, wins.
      '';
      example = [ "print-my-conversation" ];
    };

    publishHook = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = ''
        Shell command `cortex publish` runs after each publish, exported as
        CORTEX_PUBLISH_HOOK. It sees CORTEX_REVIEW_ID and CORTEX_REVIEW_URL;
        its output goes to stderr and a failure is only a warning.
      '';
      example = "notify-me-when-done \"$CORTEX_REVIEW_ID\"";
    };
  };

  config = lib.mkIf cfg.enable {
    # Only the command: the package's venv also ships python3, which would
    # shadow the user's own.
    home.packages = [
      (pkgs.runCommand "cortex-cli" { } ''
        mkdir -p $out/bin
        ln -s ${lib.getExe' cfg.package "cortex"} $out/bin/cortex
      '')
    ];
    home.sessionVariables = {
      CORTEX_URL = cfg.url;
    }
    // lib.optionalAttrs (cfg.proxyHeadersCommand != null) {
      CORTEX_PROXY_HEADERS_COMMAND = proxyHeadersCommand;
    }
    // lib.optionalAttrs (cfg.replyToCommand != null) {
      CORTEX_REPLY_TO_COMMAND = builtins.toJSON cfg.replyToCommand;
    }
    // lib.optionalAttrs (cfg.closeHook != null) { CORTEX_CLOSE_HOOK = cfg.closeHook; }
    // lib.optionalAttrs (cfg.publishHook != null) { CORTEX_PUBLISH_HOOK = cfg.publishHook; };
    # Session variables reach only shells that read them fresh. Shells that
    # inherit an older session's environment (terminal multiplexer panes, ssh
    # commands) skip them, and .zshenv runs in every zsh.
    programs.zsh.envExtra = lib.mkAfter (
      "export CORTEX_URL=${lib.escapeShellArg cfg.url}\n"
      + lib.optionalString (cfg.proxyHeadersCommand != null)
        "export CORTEX_PROXY_HEADERS_COMMAND=${lib.escapeShellArg proxyHeadersCommand}\n"
      + lib.optionalString (cfg.replyToCommand != null)
        "export CORTEX_REPLY_TO_COMMAND=${lib.escapeShellArg (builtins.toJSON cfg.replyToCommand)}\n"
      + lib.optionalString (cfg.closeHook != null)
        "export CORTEX_CLOSE_HOOK=${lib.escapeShellArg cfg.closeHook}\n"
      + lib.optionalString (cfg.publishHook != null)
        "export CORTEX_PUBLISH_HOOK=${lib.escapeShellArg cfg.publishHook}\n"
    );
  };
}
