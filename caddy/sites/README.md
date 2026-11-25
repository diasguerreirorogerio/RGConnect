# Sites extras do Caddy

Coloque aqui arquivos `.caddy` para outros serviços do VPS. Exemplo para o MCP do price_watch
rodando no host na porta 8000:

```
179.66.139.189.sslip.io {
	reverse_proxy host.docker.internal:8000
}
```

Depois rode `docker compose restart caddy`.
