import { boundProxy } from './bound-proxy.js';

const hostedFileGuidance: Record<string, string> = {
  en: 'Preview or download your finished files below.',
  zh: '在下方预览或下载已完成的文件。',
  ja: '完成したファイルを下でプレビューまたはダウンロードできます。',
  es: 'Previsualiza o descarga los archivos terminados a continuación.',
  fr: 'Prévisualisez ou téléchargez vos fichiers terminés ci-dessous.',
  de: 'Sehen Sie sich Ihre fertigen Dateien unten an oder laden Sie sie herunter.',
  ru: 'Готовые файлы можно просмотреть или скачать ниже.',
  pt: 'Pré-visualize ou descarregue os ficheiros concluídos abaixo.',
};

/** Keep the native preview/download actions, with copy suited to a hosted workspace. */
export function applyDeliverableUx(
  context: unknown,
  nativeDeliverables: { apply(context: unknown): void },
): void {
  const ctx = context as { locale: object };
  const locale = boundProxy(ctx.locale, {
    intercept(target, key) {
      if (key !== 'register') return undefined;
      const value: unknown = Reflect.get(target, key, target);
      return {
        value: (...args: unknown[]) => {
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
        },
      };
    },
  });
  nativeDeliverables.apply(boundProxy(context as object, { overrides: { locale } }));
}
