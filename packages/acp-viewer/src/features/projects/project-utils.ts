import { formatActor, formatDateTime } from '@/lib/format'
export { formatActor, formatDateTime }

export function formatBoolean(value: boolean | undefined): string {
  return value === true ? 'Yes' : 'No'
}
