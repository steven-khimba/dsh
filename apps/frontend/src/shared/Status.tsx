export function ErrorNotice({ message }: { readonly message: string }) {
  return <p className="error-panel" role="alert">{message}</p>;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The request could not be completed. Please try again.';
}
