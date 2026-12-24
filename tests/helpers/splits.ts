import { personalBreaks, type ClassifyInput } from '../../src/core/classify';

/** CAN-07 (issue #455): the input of `classify` with the windows and splits the pipeline decides before it. */
export const withSplits = (input: Omit<ClassifyInput, 'splits'>): ClassifyInput => ({ ...input, splits: personalBreaks({ ...input, categories: input.answers }) });
