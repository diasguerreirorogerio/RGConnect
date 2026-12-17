#!/usr/bin/env python3
"""Arquivos pela VPN no servidor (VPS): recebe o "Enviar arquivo..." do app RGConnect e manda arquivos para as máquinas.

Fala o mesmo protocolo do app Windows (windows-app/RGConnectTray/FileTransfer.cs, porta TCP 41680):
  quem manda:   RGCF1 {"name":..,"size":..,"sha256":..,"from":..}\\n
  quem recebe:  OK\\n  ou  NO motivo\\n
  quem manda:   os bytes do arquivo
  quem recebe:  DONE nome-salvo\\n  ou  NO motivo\\n

Uso:
  rgconnect-arquivos receber                      serviço (systemd): escuta só no IP da VPN deste servidor
  rgconnect-arquivos enviar ARQUIVO MAQUINA       manda um arquivo para uma máquina (nome ou IP 100.x)
  rgconnect-arquivos redes                        mostra as redes que este servidor enxerga na VPN

Configuração (variáveis de ambiente, o serviço lê de /etc/rgconnect-arquivos.env):
  RGCONNECT_ARQUIVOS_REDES   redes que podem mandar arquivos para cá, separadas por vírgula (ex.: suporte). Obrigatória.
  RGCONNECT_ARQUIVOS_PASTA   onde os arquivos caem (padrão: /opt/rgconnect/arquivos-recebidos)
  RGCONNECT_ARQUIVOS_PORTA   porta (padrão: 41680, a mesma do app)
  RGCONNECT_ARQUIVOS_IP      IP onde escutar (padrão: o IPv4 da VPN, de "tailscale ip -4"). Nunca escuta em 0.0.0.0.

Segurança: só escuta no IP da VPN (nada fica aberto na internet); a política do painel decide quem alcança este servidor,
e este serviço ainda confere, pela lista de máquinas da VPN, que quem conecta é de uma das redes permitidas. O arquivo é
gravado como ".parcial" e só ganha o nome final depois de conferido o SHA-256; nunca substitui outro arquivo.
"""
import hashlib
import ipaddress
import json
import os
import shutil
import socket
import socketserver
import subprocess
import sys
import threading
import uuid

PORT = 41680
MAX_BYTES = 4 * 1024 * 1024 * 1024
SPARE_BYTES = 200 * 1024 * 1024
MAGIC = "RGCF1 "
MAX_LINE = 4096
MAX_NAME = 120
PASTA_PADRAO = "/opt/rgconnect/arquivos-recebidos"
RESERVADOS = {"CON", "PRN", "AUX", "NUL"} | {f"COM{i}" for i in range(1, 10)} | {f"LPT{i}" for i in range(1, 10)}


class Recusa(Exception):
    """Erro com mensagem para mostrar à pessoa."""


def log(msg):
    print(msg, flush=True)


# ---------- VPN (tailscale) ----------

def tailscale_status():
    try:
        out = subprocess.run(["tailscale", "status", "--json"], capture_output=True, timeout=15, check=True).stdout
        return json.loads(out)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def ip_da_vpn():
    try:
        out = subprocess.run(["tailscale", "ip", "-4"], capture_output=True, timeout=15, check=True, text=True).stdout
    except (OSError, subprocess.SubprocessError):
        return ""
    for linha in out.split():
        try:
            if ipaddress.ip_address(linha.strip()).version == 4:
                return linha.strip()
        except ValueError:
            continue
    return ""


def nome_da_rede(status, user_id):
    """Nome da rede (usuário do Headscale) de um UserID. O Tailscale mostra o nome em LoginName (às vezes com @)."""
    u = (status.get("User") or {}).get(str(user_id)) or {}
    login = str(u.get("LoginName") or "")
    return login.split("@")[0] if login else ""


def maquinas(status):
    """Lista (nome, ip, rede, online) das máquinas que este servidor enxerga."""
    res = []
    for p in (status.get("Peer") or {}).values():
        ips = [ip for ip in (p.get("TailscaleIPs") or []) if ":" not in ip]
        if not ips:
            continue
        res.append((str(p.get("HostName") or ""), ips[0], nome_da_rede(status, p.get("UserID")), bool(p.get("Online"))))
    return res


def confere_remetente(ip, status, redes):
    """None se pode mandar; senão o motivo da recusa (vai para quem mandou)."""
    if status is None:
        return "o servidor não conseguiu consultar a VPN"
    for p in (status.get("Peer") or {}).values():
        if ip in (p.get("TailscaleIPs") or []):
            rede = nome_da_rede(status, p.get("UserID"))
            if rede and rede.lower() in redes:
                return None
            return "só a equipe de suporte pode mandar arquivos para o servidor"
    return "não é uma máquina da VPN"


# ---------- nomes ----------

def nome_seguro(bruto):
    s = (bruto or "").replace("\\", "/").split("/")[-1]
    s = "".join("_" if (ord(c) < 32 or c in '<>:"|?*') else c for c in s)
    s = s.strip().rstrip(". ")
    if len(s) > MAX_NAME:
        raiz, ext = os.path.splitext(s)
        if len(ext) > 16:
            ext = ""
        s = s[: MAX_NAME - len(ext)].rstrip(". ") + ext
    if not s or not s.strip("."):
        return "arquivo"
    if s.split(".")[0].upper() in RESERVADOS:
        s = "_" + s
    if s.startswith("."):
        s = "_" + s   # nada de arquivo escondido (nem confusão com os ".parcial")
    return s


def grava_sem_substituir(temp, pasta, nome):
    """Dá o nome final ao arquivo: "nome.ext", "nome (2).ext"... Nunca substitui (link atômico)."""
    raiz, ext = os.path.splitext(nome)
    for i in range(1, 10000):
        candidato = nome if i == 1 else f"{raiz} ({i}){ext}"
        destino = os.path.join(pasta, candidato)
        try:
            os.link(temp, destino)
            os.unlink(temp)
            return candidato
        except FileExistsError:
            continue
    candidato = f"{raiz} ({uuid.uuid4().hex[:8]}){ext}"
    os.link(temp, os.path.join(pasta, candidato))
    os.unlink(temp)
    return candidato


# ---------- protocolo ----------

def le_linha(sock):
    buf = bytearray()
    while len(buf) <= MAX_LINE:
        b = sock.recv(1)
        if not b:
            return None
        if b == b"\n":
            return buf.decode("utf-8", "replace").rstrip("\r")
        buf += b
    return None


def escreve_linha(sock, texto):
    sock.sendall((texto + "\n").encode("utf-8"))


def le_cabecalho(linha):
    if not linha or not linha.startswith(MAGIC):
        return None
    try:
        d = json.loads(linha[len(MAGIC):])
    except ValueError:
        return None
    if not isinstance(d, dict):
        return None
    nome, tam, sha, de = d.get("name"), d.get("size"), str(d.get("sha256") or "").lower(), str(d.get("from") or "")
    if not isinstance(nome, str) or not nome or not isinstance(tam, int) or isinstance(tam, bool) or tam < 0:
        return None
    if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha):
        return None
    return {"name": nome, "size": tam, "sha256": sha, "from": de[:100]}


# ---------- receber ----------

class Recebedor(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, endereco, pasta, redes, status_fn=tailscale_status):
        self.pasta = pasta
        self.redes = redes
        self.status_fn = status_fn
        self.vagas = threading.BoundedSemaphore(2)
        super().__init__(endereco, Atendimento)


class Atendimento(socketserver.BaseRequestHandler):
    def recusa(self, motivo):
        try:
            escreve_linha(self.request, "NO " + motivo)
        except OSError:
            pass
        log(f"recusado {self.client_address[0]}: {motivo}")

    def handle(self):
        srv = self.server
        ip = self.client_address[0]
        if ip.startswith("::ffff:"):
            ip = ip[7:]
        self.request.settimeout(60)
        motivo = confere_remetente(ip, srv.status_fn(), srv.redes)   # antes de ler qualquer coisa
        if motivo:
            return self.recusa(motivo)
        if not srv.vagas.acquire(blocking=False):
            return self.recusa("o servidor já está recebendo outros arquivos; tente daqui a pouco")
        try:
            self.recebe(ip)
        finally:
            srv.vagas.release()

    def recebe(self, ip):
        srv = self.server
        try:
            h = le_cabecalho(le_linha(self.request))
        except OSError:
            return
        if h is None:
            return self.recusa("envio inválido")
        if h["size"] > MAX_BYTES:
            return self.recusa("o arquivo passa de 4 GB")
        try:
            os.makedirs(srv.pasta, mode=0o750, exist_ok=True)
            if shutil.disk_usage(srv.pasta).free < h["size"] + SPARE_BYTES:
                return self.recusa("não há espaço livre suficiente no disco")
        except OSError:
            return self.recusa("não foi possível usar a pasta de arquivos recebidos")

        temp = os.path.join(srv.pasta, "." + uuid.uuid4().hex + ".parcial")
        ok = False
        try:
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o640)
            escreve_linha(self.request, "OK")
            sha = hashlib.sha256()
            falta = h["size"]
            with os.fdopen(fd, "wb") as f:
                while falta > 0:
                    bloco = self.request.recv(min(81920, falta))
                    if not bloco:
                        log(f"conexão caiu: {h['name']} de {ip}")
                        return   # o parcial é apagado abaixo
                    f.write(bloco)
                    sha.update(bloco)
                    falta -= len(bloco)
            if sha.hexdigest() != h["sha256"]:
                return self.recusa("o arquivo chegou diferente do enviado")
            final = grava_sem_substituir(temp, srv.pasta, nome_seguro(h["name"]))
            ok = True
            escreve_linha(self.request, "DONE " + final)
            log(f"recebido {final} ({h['size']} bytes) de {h['from'] or '?'} ({ip})")
        except OSError:
            if not ok:
                self.recusa("não foi possível gravar o arquivo")
        finally:
            if not ok:
                try:
                    os.unlink(temp)
                except OSError:
                    pass


def redes_permitidas():
    return {r.strip().lower() for r in os.environ.get("RGCONNECT_ARQUIVOS_REDES", "").split(",") if r.strip()}


def cmd_receber():
    redes = redes_permitidas()
    if not redes:
        raise Recusa("defina RGCONNECT_ARQUIVOS_REDES (ex.: suporte) em /etc/rgconnect-arquivos.env.")
    pasta = os.environ.get("RGCONNECT_ARQUIVOS_PASTA") or PASTA_PADRAO
    porta = int(os.environ.get("RGCONNECT_ARQUIVOS_PORTA") or PORT)
    ip = os.environ.get("RGCONNECT_ARQUIVOS_IP") or ip_da_vpn()
    if not ip:
        raise Recusa("a VPN deste servidor não está conectada (tailscale ip -4 não devolveu nada).")
    try:
        geral = ipaddress.ip_address(ip).is_unspecified
    except ValueError:
        raise Recusa(f"IP inválido para escutar: {ip}")
    if geral:
        raise Recusa("não escuto em todos os endereços: informe o IP da VPN.")
    os.umask(0o027)
    os.makedirs(pasta, mode=0o750, exist_ok=True)
    srv = Recebedor((ip, porta), pasta, redes)
    log(f"recebendo arquivos em {ip}:{porta} -> {pasta} (redes permitidas: {', '.join(sorted(redes))})")
    srv.serve_forever()


# ---------- enviar ----------

def acha_maquina(alvo, status):
    try:
        ipaddress.ip_address(alvo)
        return alvo, alvo
    except ValueError:
        pass
    if status is None:
        raise Recusa("não consegui consultar a VPN deste servidor (tailscale status).")
    achadas = [m for m in maquinas(status) if m[0].lower() == alvo.lower()]
    if not achadas:
        raise Recusa(f'não achei a máquina "{alvo}" na VPN. Veja os nomes com: rgconnect-arquivos redes')
    if len(achadas) > 1:
        raise Recusa(f'há mais de uma máquina chamada "{alvo}". Use o IP: ' + ", ".join(m[1] for m in achadas))
    return achadas[0][1], achadas[0][0]


def enviar(caminho, host, porta, de):
    if not os.path.isfile(caminho):
        raise Recusa("o arquivo não foi encontrado.")
    tam = os.path.getsize(caminho)
    if tam > MAX_BYTES:
        raise Recusa("o arquivo passa de 4 GB.")
    sha = hashlib.sha256()
    with open(caminho, "rb") as f:
        for bloco in iter(lambda: f.read(1 << 20), b""):
            sha.update(bloco)
    cab = {"name": os.path.basename(caminho), "size": tam, "sha256": sha.hexdigest(), "from": de}
    try:
        s = socket.create_connection((host, porta), timeout=8)
    except OSError:
        raise Recusa("a máquina não respondeu. Ela precisa estar online, com o RGConnect 1.7.0 ou mais novo e com "
                     '"Receber arquivos do suporte" ligado nas Configurações.')
    with s:
        s.settimeout(120)
        try:
            escreve_linha(s, MAGIC + json.dumps(cab, ensure_ascii=False, separators=(",", ":")))
            resp = le_linha(s)
            if resp is None:
                raise Recusa("a máquina fechou a conexão sem responder.")
            if resp.startswith("NO "):
                raise Recusa("a máquina recusou: " + resp[3:] + ".")
            if resp != "OK":
                raise Recusa("resposta inesperada da máquina.")
            enviados = 0
            with open(caminho, "rb") as f:
                while enviados < tam:
                    bloco = f.read(min(81920, tam - enviados))
                    if not bloco:
                        break
                    s.sendall(bloco)
                    enviados += len(bloco)
            if enviados != tam:
                raise Recusa("o arquivo mudou enquanto era enviado. Tente de novo.")
            fim = le_linha(s)
        except OSError:
            raise Recusa("a conexão caiu durante o envio. Tente de novo.")
    if fim and fim.startswith("DONE "):
        return fim[5:]
    if fim and fim.startswith("NO "):
        raise Recusa("a máquina recusou: " + fim[3:] + ".")
    raise Recusa("a máquina não confirmou o recebimento.")


def cmd_enviar(caminho, alvo):
    status = tailscale_status()
    host, nome = acha_maquina(alvo, status)
    de = str(((status or {}).get("Self") or {}).get("HostName") or socket.gethostname())
    porta = int(os.environ.get("RGCONNECT_ARQUIVOS_PORTA") or PORT)
    salvo = enviar(caminho, host, porta, de)
    log(f"Arquivo entregue em {nome}: Documentos\\Arquivos RGConnect\\{salvo}")


def cmd_redes():
    status = tailscale_status()
    if status is None:
        raise Recusa("não consegui consultar a VPN deste servidor (tailscale status).")
    eu = nome_da_rede(status, (status.get("Self") or {}).get("UserID"))
    log(f"Este servidor está na rede: {eu or '?'}")
    for nome, ip, rede, online in sorted(maquinas(status), key=lambda m: (m[2], m[0])):
        log(f"  {rede or '?':<20} {nome:<30} {ip:<16} {'online' if online else 'offline'}")


def main(argv):
    try:
        if len(argv) == 2 and argv[1] == "receber":
            cmd_receber()
        elif len(argv) == 4 and argv[1] == "enviar":
            cmd_enviar(argv[2], argv[3])
        elif len(argv) == 2 and argv[1] == "redes":
            cmd_redes()
        else:
            print(__doc__.split("Configuração")[0].strip(), file=sys.stderr)
            return 2
    except Recusa as e:
        print("Erro: " + str(e), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
