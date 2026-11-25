#!/usr/bin/env bash
# Gera a configuração do Headscale para o teste de integração a partir de headscale/config.yaml (a mesma de produção),
# mudando só o que precisa para rodar isolado: endereço do servidor, DERP sem internet e sem atualização automática.
# Uso:  prepare-headscale.sh SAIDA.yaml [PASTA_DADOS PASTA_RUN PORTA]
#   sem as pastas, mantém os caminhos de dentro do contêiner (/var/lib/headscale, /var/run/headscale).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
src="$here/../../../headscale/config.yaml"
out="${1:?Informe o arquivo de saída}"
data="${2:-}"; run="${3:-}"; port="${4:-8080}"

python3 - "$src" "$out" "$data" "$run" "$port" <<'PY'
import re, sys
src, out, data, run, port = sys.argv[1:6]
s = open(src, encoding='utf-8').read()
s = re.sub(r'(?m)^server_url:.*$', f'server_url: http://127.0.0.1:{port}', s)
# DERP: sem lista pública (o ambiente de teste pode não ter internet) e sem atualização automática
s = re.sub(r'(?m)^  urls:\n    - .*\n', '  urls: []\n', s)
s = s.replace('auto_update_enabled: true', 'auto_update_enabled: false')
if data:
    s = re.sub(r'(?m)^listen_addr:.*$', f'listen_addr: 127.0.0.1:{port}', s)
    s = re.sub(r'(?m)^metrics_listen_addr:.*$', f'metrics_listen_addr: 127.0.0.1:{int(port) + 1000}', s)
    s = re.sub(r'(?m)^grpc_listen_addr:.*$', f'grpc_listen_addr: 127.0.0.1:{int(port) + 2000}', s)
    s = re.sub(r'(?m)^(\s*)stun_listen_addr:.*$', lambda m: f'{m.group(1)}stun_listen_addr: "127.0.0.1:{int(port) + 3000}"', s)
    s = s.replace('/var/lib/headscale', data).replace('/var/run/headscale', run)
for needed in ('policy:\n  mode: database', 'urls: []', 'auto_update_enabled: false'):
    if needed not in s:
        sys.exit(f'configuração inesperada: faltou "{needed}" depois da transformação')
open(out, 'w', encoding='utf-8').write(s)
PY
echo "configuração escrita em $out"
