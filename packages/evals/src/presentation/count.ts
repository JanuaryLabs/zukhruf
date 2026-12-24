// A count of things with a thousands separator, such as 1,271, which every
// section of every family writes counts with.
const counts = new Intl.NumberFormat('en');
export const count = (value: number): string => counts.format(value);
