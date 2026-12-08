using System;

namespace RGConnectTray
{
    /// <summary>O que "Mover para o servidor novo" vai fazer (decidido sem tocar em nada na máquina).</summary>
    public class MigrationPlan
    {
        public bool Needed;                    // há o que mover?
        public string Reason = "";             // por que não (ou o que foi visto), em português
        public string Error = "";              // algo impede de decidir (mostrado como erro)
        public string Network = "";            // rede em que a máquina está (nome técnico): a migração mantém a mesma rede
        public string Hostname = "";           // nome desta máquina na rede
        public string OldLoginServer = "";     // servidor de controle em que o Tailscale está agora
        public string NewLoginServer = "";     // o que o painel anuncia hoje
        public string NewPanelUrl = "";        // endereço do painel a usar (o que o painel antigo anuncia, ou o atual)
        public bool PanelChanges;              // o endereço do painel também muda
    }

    /// <summary>
    /// Mudança de servidor de controle (por exemplo, de hs.&lt;IP&gt;.sslip.io para um domínio próprio). O app só decide e valida
    /// endereços aqui; entrar na rede de novo é o mesmo fluxo de "Entrar em uma rede", que pede a senha da rede.
    /// </summary>
    public static class Migration
    {
        /// <summary>
        /// Reduz o endereço a "https://servidor[:porta]". Devolve "" se não for um endereço seguro e simples:
        /// só https, sem usuário e senha, sem caminho, consulta ou fragmento.
        /// </summary>
        public static string Origin(string url)
        {
            url = (url ?? "").Trim();
            Uri u;
            if (url.Length == 0 || !Uri.TryCreate(url, UriKind.Absolute, out u)) return "";
            if (u.Scheme != Uri.UriSchemeHttps || u.UserInfo.Length > 0 || u.Host.Length == 0) return "";
            if (u.Query.Length > 0 || u.Fragment.Length > 0) return "";
            if (u.AbsolutePath != "/" && u.AbsolutePath.Length > 0) return "";
            return "https://" + u.Host.ToLowerInvariant() + (u.IsDefaultPort ? "" : ":" + u.Port);
        }

        /// <summary>Só o nome do servidor (para mostrar ao usuário).</summary>
        public static string Host(string url)
        {
            var o = Origin(url);
            return o.Length > 0 ? new Uri(o).Host : (url ?? "").Trim();
        }

        /// <summary>
        /// Decide se esta máquina precisa mudar de servidor e para onde.
        /// controlUrl: servidor de controle em que o Tailscale está ("" se não deu para ler);
        /// announcedPanelUrl / announcedLoginServer: o que o painel atual anuncia em /api/public/info.
        /// </summary>
        public static MigrationPlan Plan(Status st, string controlUrl, string currentPanelUrl, string announcedPanelUrl, string announcedLoginServer)
        {
            var p = new MigrationPlan();
            st = st ?? new Status();
            if (!st.Connected) { p.Reason = "Esta máquina não está conectada a uma rede. Ligue a VPN antes."; return p; }
            p.Network = st.NetworkName;
            p.Hostname = (st.SelfHost.Length > 0 ? st.SelfHost : st.SelfName).ToLowerInvariant();

            var newLogin = Origin(announcedLoginServer);
            if (newLogin.Length == 0) { p.Error = "O painel não informou um endereço seguro (https) para o servidor de controle."; return p; }
            p.NewLoginServer = newLogin;

            var cur = Origin(controlUrl);
            p.OldLoginServer = cur;
            if (cur.Length == 0) { p.Reason = "Não foi possível ler o servidor de controle em uso."; return p; }
            if (cur == newLogin) { p.Reason = "Esta máquina já usa o servidor atual (" + Host(newLogin) + ")."; return p; }

            var now = Origin(currentPanelUrl);
            var announced = Origin(announcedPanelUrl);
            p.NewPanelUrl = announced.Length > 0 ? announced : now;
            if (p.NewPanelUrl.Length == 0) { p.Error = "O endereço do painel não é válido."; return p; }
            p.PanelChanges = p.NewPanelUrl != now;

            if (p.Network.Length == 0) { p.Error = "Não sei em que rede esta máquina está."; return p; }
            p.Needed = true;
            return p;
        }
    }
}
