/** Starts downloading the two most used font files with the page, so text does not move when they arrive. */
export function preloadFonts() {
  return {
    name: 'absolute-cinema-preload-fonts',
    transformIndexHtml: {
      order: 'post',
      handler(_html, context) {
        return Object.keys(context.bundle ?? {})
          .filter(file => /manrope-(latin|cyrillic)-wght-normal.*\.woff2$/.test(file))
          .map(file => ({ tag: 'link', injectTo: 'head', attrs: { rel: 'preload', as: 'font', type: 'font/woff2', href: '/' + file, crossorigin: true } }));
      },
    },
  };
}
