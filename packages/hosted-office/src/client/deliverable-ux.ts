const hostedFileGuidance: Record<string, string> = {
  en: 'Preview your finished files below. Downloads are available in Files.',
  zh: '在下方预览已完成的文件。可在“文件”中下载。',
  ja: '完成したファイルを下でプレビューできます。「ファイル」からダウンロードできます。',
  es: 'Previsualiza los archivos terminados a continuación. Puedes descargarlos desde Archivos.',
  fr: 'Prévisualisez vos fichiers terminés ci-dessous. Vous pouvez les télécharger depuis Fichiers.',
  de: 'Sehen Sie sich Ihre fertigen Dateien unten an. Downloads finden Sie unter Dateien.',
  ru: 'Готовые файлы можно просмотреть ниже и скачать в разделе «Файлы».',
  pt: 'Pré-visualize os ficheiros concluídos abaixo. Pode descarregá-los em Ficheiros.',
};

/** Keep the native preview/download actions, with copy suited to a hosted workspace. */
export function applyDeliverableUx(
  context: unknown,
  nativeDeliverables: { apply(context: unknown): void },
): void {
  const ctx = context as { locale: object };
  const locale = new Proxy(ctx.locale, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === 'register') return (...args: unknown[]) => {
        if (args[0] === 'deliverables' && args.length === 2) {
          const dictionaries = args[1] as Record<string, Record<string, string>>;
          args[1] = Object.fromEntries(Object.entries(dictionaries).map(([language, dictionary]) => [
            language,
            hostedFileGuidance[language] === undefined ? dictionary : {
              ...dictionary, 'presented.unavailable': hostedFileGuidance[language],
            },
          ]));
        }
        return Reflect.apply(value as (...args: unknown[]) => unknown, target, args);
      };
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  nativeDeliverables.apply(new Proxy(context as object, {
    get(target, key) {
      if (key === 'locale') return locale;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }));
}
