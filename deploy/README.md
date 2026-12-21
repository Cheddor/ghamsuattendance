# Production deployment

The supported hosted target is Render using the root [render.yaml](../render.yaml). Render provides the public reverse proxy, managed TLS certificates, deploy-on-push, health-check restarts, and the managed PostgreSQL database declared in the Blueprint.

## Render

1. Push this repository to GitHub.
2. In Render, choose **New > Blueprint** and select the repository.
3. Set every `sync: false` value in the Render dashboard. Use long random values for `SESSION_SECRET` and `QR_SECRET`; never commit them.
4. Render provisions `ghamsu-attendance-db` and injects its private connection string as `DATABASE_URL`; do not point the service at your local `127.0.0.1` database.
5. Set `FRONTEND_URL` and `CORS_ORIGIN` to the exact HTTPS application URL, for example `https://attendance.example.org`.
6. Deploy. Render checks `/health`; a non-2xx response prevents the service from being treated as ready.

The production image applies pending migrations under a PostgreSQL advisory lock before starting the HTTP server. The database role therefore needs permission to create and alter the application's schema, while it does not need permission to create databases.

## Self-hosted Docker

Copy `.env.example` to `.env.production`, replace every placeholder, and run from the `deploy` directory:

```text
docker compose -f docker-compose.prod.yml up -d --build
```

Set `APP_DOMAIN` to a DNS name pointing at the server. Caddy obtains and renews the HTTPS certificate automatically. Do not expose port 8000 publicly; only ports 80 and 443 should be reachable from the internet.

Operational checks:

```text
docker compose -f docker-compose.prod.yml ps
curl -fsS https://attendance.example.org/health
docker compose -f docker-compose.prod.yml logs --tail=100 app
```

The application emits one JSON access log per request. Set `ERROR_MONITORING_WEBHOOK_URL` to an HTTPS error relay if centralized exception reporting is required.
