# nix-darwin module: the Cortex server as a kept-alive launchd user agent
# (`cortex serve`). Options are generic; the consumer supplies the bind
# address (a private interface, e.g. the host's tailnet IP) and the port.
# Agents get the CLI and CORTEX_URL from the home-manager module (home.nix),
# on this machine as on any other.
self:
{ config, lib, pkgs, ... }:

let
  cfg = config.services.cortex;
  exe = lib.getExe' cfg.package "cortex";
in
{
  options.services.cortex = {
    enable = lib.mkEnableOption "the Cortex review server";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      description = "The installed Cortex package (server and CLI).";
    };

    user = lib.mkOption {
      type = lib.types.str;
      description = "Login user whose session runs the server and owns its state.";
      example = "local-user";
    };

    bind = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "Address the server listens on. Use a private interface's IP to keep it off the public network.";
      example = "100.64.0.2";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 7071;
      description = "TCP port the server listens on.";
    };

    stateDir = lib.mkOption {
      type = lib.types.str;
      default = "/Users/${cfg.user}/.local/state/cortex";
      defaultText = lib.literalExpression ''"/Users/''${user}/.local/state/cortex"'';
      description = "Reviews and the log (XDG state dir), exported as CORTEX_STATE_DIR.";
    };

    environment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = "Extra server settings (CORTEX_* variables, e.g. CORTEX_STALE_DAYS).";
    };

    label = lib.mkOption {
      type = lib.types.str;
      default = "org.example.cortex";
      description = "launchd Label; immutable once shipped.";
    };

    firewallException = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Allow the server's (unsigned, store-path) interpreter through the macOS
        application firewall at activation. Without it an enabled firewall
        silently drops every inbound connection to the bind address.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    system.activationScripts.postActivation.text = lib.mkAfter (''
      # launchd opens StandardOutPath before the server runs; create the state
      # dir as the user so no parent (~/.local/state) ends up owned by root.
      /usr/bin/sudo -u ${lib.escapeShellArg cfg.user} /bin/mkdir -p ${lib.escapeShellArg cfg.stateDir}
    '' + lib.optionalString cfg.firewallException ''
      # The listening process is the venv's own python binary; the firewall
      # keys on that path, which changes with every package update.
      _vd_py="$(/usr/bin/readlink -f ${cfg.package}/bin/python3)"
      /usr/libexec/ApplicationFirewall/socketfilterfw --add "$_vd_py" >/dev/null 2>&1 || true
      /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$_vd_py" >/dev/null 2>&1 || true
    '');

    launchd.user.agents.cortex.serviceConfig = {
      Label = cfg.label;
      ProgramArguments = [ exe "serve" ];
      EnvironmentVariables = {
        HOME = "/Users/${cfg.user}";
        CORTEX_BIND = cfg.bind;
        CORTEX_PORT = toString cfg.port;
        CORTEX_STATE_DIR = cfg.stateDir;
      } // cfg.environment;
      RunAtLoad = true;
      KeepAlive = true;
      # A bind that fails (interface not up yet) retries every 30 s.
      ThrottleInterval = 30;
      ProcessType = "Background";
      WorkingDirectory = cfg.stateDir;
      StandardOutPath = "${cfg.stateDir}/cortex.log";
      StandardErrorPath = "${cfg.stateDir}/cortex.log";
    };
  };
}
