import { Alert, AlertDescription, AlertTitle } from '@contentworker/ui/alert';
import { Button } from '@contentworker/ui/button';
import { apiErrorMessage, isForbidden } from '~/cms/lib/management';

export function ListReadError({
  resource,
  error,
  retry,
}: {
  resource: string;
  error: unknown;
  retry: () => Promise<unknown>;
}) {
  if (isForbidden(error)) {
    return (
      <Alert>
        <AlertTitle>Your role can’t view {resource} in this space.</AlertTitle>
      </Alert>
    );
  }
  return (
    <Alert variant="destructive">
      <AlertTitle>Couldn’t load {resource}</AlertTitle>
      <AlertDescription>
        <p>{apiErrorMessage(error)}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void retry()}>
          Try again
        </Button>
      </AlertDescription>
    </Alert>
  );
}
