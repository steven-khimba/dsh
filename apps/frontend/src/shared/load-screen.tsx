import { useEffect, useState, type ComponentType, type ReactNode } from 'react';

type ScreenResult<Props> =
  | { readonly Component: ComponentType<Props> }
  | { readonly error: unknown };

export type SplitScreen<Props extends object> = ComponentType<Props> & {
  preload(): void;
};

/** Resolve the split module independently of React's Suspense fallback timing. */
export function loadScreen<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  pending: (props: Props) => ReactNode,
  failed?: (error: unknown, retry: () => void, props: Props) => ReactNode,
): SplitScreen<Props> {
  let loaded: ComponentType<Props> | undefined;
  let inFlight: Promise<ComponentType<Props>> | undefined;

  const startLoad = (): Promise<ComponentType<Props>> => {
    if (loaded) return Promise.resolve(loaded);
    if (inFlight) return inFlight;
    const request = load()
      .then(Component => {
        loaded = Component;
        return Component;
      })
      .catch((error: unknown) => {
        if (inFlight === request) inFlight = undefined;
        throw error;
      });
    inFlight = request;
    return request;
  };

  function SplitScreenComponent(props: Props) {
    const [result, setResult] = useState<ScreenResult<Props> | undefined>(() => loaded ? { Component: loaded } : undefined);
    useEffect(() => {
      if (result) return;
      let active = true;
      startLoad().then(
        Component => { if (active) setResult({ Component }); },
        (error: unknown) => { if (active) setResult({ error }); },
      );
      return () => { active = false; };
    }, [result]);
    if (!result) return pending(props);
    if ('error' in result) {
      if (!failed) throw result.error;
      return failed(result.error, () => { setResult(undefined); }, props);
    }
    return <result.Component {...props} />;
  }

  SplitScreenComponent.preload = () => {
    startLoad().catch(() => undefined);
  };
  return SplitScreenComponent;
}
