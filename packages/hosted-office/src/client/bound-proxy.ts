export interface BoundProxyInterception {
  readonly value: unknown;
}

export interface BoundProxyOptions<T extends object> {
  readonly overrides?: Partial<Record<PropertyKey, unknown>>;
  readonly intercept?: (target: T, key: PropertyKey) => BoundProxyInterception | undefined;
}

/**
 * Expose an object through a proxy without losing service method receivers.
 * Interceptions run before fixed overrides and the receiver-safe fallback.
 */
export function boundProxy<T extends object>(target: T, options: BoundProxyOptions<T> = {}): T {
  return new Proxy(target, {
    get(object, key) {
      const interception = options.intercept?.(object, key);
      if (interception !== undefined) return interception.value;
      if (options.overrides !== undefined && Object.prototype.hasOwnProperty.call(options.overrides, key)) {
        return options.overrides[key];
      }
      const value = Reflect.get(object, key, object) as unknown;
      return typeof value === 'function' ? value.bind(object) as unknown : value;
    },
  });
}
