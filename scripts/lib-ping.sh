#!/usr/bin/env bash
# Funções para avisar serviços de monitoramento (heartbeat) por HTTP. Use com:  . "$(dirname "$0")/lib-ping.sh"
# Serviços como healthchecks.io ou Uptime Kuma (push) esperam um GET periódico e alertam quando ele para de chegar.

# Só o endereço do servidor: a URL inteira costuma carregar o token e não deve aparecer em logs.
url_host() { local h="${1#*://}"; printf '%s' "${h%%[/?]*}"; }

# ping_url URL: GET com tempo limite e 2 tentativas. Sem URL, não faz nada. Retorna erro se não conseguiu avisar.
ping_url() {
  local url="${1:-}"
  [[ -n "$url" ]] || return 0
  if curl -fsS -m 10 --retry 2 -o /dev/null "$url" 2>/dev/null; then return 0; fi
  echo "Aviso: não consegui avisar o monitoramento em $(url_host "$url")." >&2
  return 1
}
