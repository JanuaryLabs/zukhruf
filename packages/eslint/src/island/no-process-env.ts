import { outsideModule } from '../authoring/owner.ts';
import { scopedRule } from '../authoring/scoped-rule.ts';
import { selectorRule } from '../authoring/selector-rule.ts';

// The launch of @zukhruf/process builds the environment of a child process,
// and it finds the keeper's `sleep` on the parent's PATH, a runtime helper as
// process.execPath is (packages/process ADR 0004, #8033).
export default scopedRule(
  selectorRule({
    description: 'Disallow reading process.env in library code',
    selectors: [
      "MemberExpression[object.name='process']:matches([computed=false][property.name='env'], [computed=true][property.value='env'])",
      "VariableDeclarator[init.name='process'] > ObjectPattern > Property[key.name='env']",
    ],
    message:
      'Library code must not read process.env. Take the value as an option the library types; the host reads its environment.',
  }),
  outsideModule('@zukhruf/process', 'src/launch.ts'),
);
