# Assinatura das versões do app, pelo Windows

Com a versão assinada, as máquinas instalam o app novo sozinhas, sem perguntar. Detalhes no README, em
"Atualização sem perguntar (versões assinadas)".

- `gerar-chave.cmd`: rode uma vez. Cria a chave privada em `%USERPROFILE%\.rgconnect-assinatura` e copia a parte pública.
- `assinar-versao.cmd`: rode a cada versão nova do app. Pede o número do PR, baixa o app daquele PR do GitHub, assina e copia a assinatura.

Os dois chamam `rgconnect-assinatura.ps1`. Para pegar os arquivos: no GitHub, **Code > Download ZIP**, extraia e abra esta pasta.
O Windows pode avisar que o arquivo veio da internet na primeira vez.

Guarde uma cópia da pasta `.rgconnect-assinatura` num pendrive e nunca mande a chave privada a ninguém.
Se ela se perder, nada quebra: as máquinas voltam a perguntar antes de atualizar.
