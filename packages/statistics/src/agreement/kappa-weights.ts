// The disagreement weights of a weighted kappa: weight(row, column) is the
// weight of the cell where one rater gives the label at index row and the
// other the label at index column, 0 on the diagonal. The weights of
// scikit-learn's cohen_kappa_score are Unweighted (weights=None),
// LinearWeights and QuadraticWeights (Strategy). A caller with weights of
// its own writes another.
export interface KappaWeights {
  weight(row: number, column: number): number;
}
