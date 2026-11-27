export declare const addDays: (iso: string, n: number) => string;
export declare function calendar(from: string, to: string): string[];
export declare function sliceInclusive<T extends { date: string }>(daily: T[], days: number): T[];
export declare function missingDates(daily: Array<{ date: string }>, days: number): string[];
