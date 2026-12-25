/** @type {import('tailwindcss').Config} */
module.exports = {
    content: ["./index.html", "./notes/**/*.html", "./scripts/build-notes.mjs"],
    theme: {
        extend: {
            colors: {
                cyber: {
                    dark: '#09090b',
                    card: '#111114',
                    primary: '#c026d3',
                    secondary: '#06b6d4',
                    accent: '#10b981',
                }
            },
            fontFamily: {
                sans: ['Inter', 'sans-serif'],
                mono: ['JetBrains Mono', 'monospace'],
            }
        }
    },
    plugins: []
}
