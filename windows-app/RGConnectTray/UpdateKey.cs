namespace RGConnectTray
{
    /// <summary>
    /// Chave pública (RSA, formato XML do .NET) que confere a assinatura das versões novas do app.
    /// Vazia = sem atualização silenciosa: o app só avisa e pergunta antes de atualizar.
    /// Gere com: scripts/assinar-app.sh gerar (a chave privada fica fora do repositório).
    /// </summary>
    public static class UpdateKey
    {
        public const string PublicKeyXml = "";
    }
}
