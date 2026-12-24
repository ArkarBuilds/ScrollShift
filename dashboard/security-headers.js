// Production security headers, generated at build time so connect-src names the real API.
export function buildSecurityHeaders(apiOrigin) {
    const csp = [
        "default-src 'self'",
        "script-src 'self'",
        // React inline style attributes need this.
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        `connect-src 'self' ${apiOrigin}`,
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'"
    ].join("; ");

    return {
        "Content-Security-Policy": `${csp}; frame-ancestors 'none'`,
        "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
        // frame-ancestors is ignored in a <meta> tag, so the tag omits it.
        metaCsp: csp
    };
}

export function securityHeadersPlugin(apiOrigin) {
    const { metaCsp, ...headers } = buildSecurityHeaders(apiOrigin);
    return {
        name: "scrollshift-security-headers",
        transformIndexHtml: () => [
            {
                tag: "meta",
                attrs: { "http-equiv": "Content-Security-Policy", content: metaCsp },
                injectTo: "head-prepend"
            }
        ],
        generateBundle() {
            // Read by Netlify/Cloudflare Pages. Render static sites ignore it: copy the
            // same values into Render's Headers settings (docs/deployment.md).
            this.emitFile({
                type: "asset",
                fileName: "_headers",
                source: `/*\n${Object.entries(headers)
                    .map(([name, value]) => `  ${name}: ${value}`)
                    .join("\n")}\n`
            });
        }
    };
}
