export const fileDrag = (dt: Pick<DataTransfer, "types">): boolean => dt.types.includes("Files");
