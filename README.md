# Nóminas

Panel privado para analizar nóminas en `danieta.com/nominas`.

- Worker de Cloudflare con React/Vite y API Hono.
- D1 compartida `cuentas-y-ahorro`; todas las tablas usan el prefijo `nominas_`.
- Los PDF y los datos extraídos no se guardan en GitHub.
- El PIN y `AUTH_SECRET` se configuran como secretos de Cloudflare.

## Desarrollo

```bash
npm install
npm run check
npm run build
```

## Importación

La aplicación permite adjuntar un PDF desde **Importar nómina**. El nombre debe seguir
`AAAA_MM_COD_RECIBO_NOMINA.pdf`; el código se gestiona en **Ajustes → Empresas y códigos**.
Las empresas nuevas usan el extractor general y su primera nómina queda marcada para revisión.

Para importaciones históricas por lotes:

1. Extraer los PDF fuera del repositorio o bajo `tmp/`.
2. Ejecutar `python tools/extract_payrolls.py <directorio-pdf> tmp/nominas-import.sql`.
3. Aplicar las migraciones y después el SQL generado directamente a D1.

El importador marca los documentos con baja confianza para su revisión en la aplicación.
