import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ComponentProps } from 'react';

import type { Editable as EditableType } from '@zukhruf/ui';

test('the types refuse an unlabelled Input, a mixed owner mode, mixed controlled and uncontrolled editing, and a save that returns nothing', () => {
  type RootProps = ComponentProps<typeof EditableType>;
  type InputProps = ComponentProps<typeof EditableType.Input>;
  const commit = async () => undefined;
  const change = () => undefined;

  const accepted: unknown[] = [
    { 'aria-label': 'Title' } satisfies InputProps,
    {
      value: '',
      editing: true,
      saving: false,
      onEditingChange: change,
      onValueCommit: change,
      children: null,
    } satisfies RootProps,
    {
      value: '',
      editing: true,
      onEditingChange: change,
      onValueCommit: commit,
      children: null,
    } satisfies RootProps,
    {
      value: '',
      defaultEditing: true,
      onValueCommit: commit,
      children: null,
    } satisfies RootProps,
  ];

  const unlabelled = {};
  const savingWithoutEditing = {
    value: '',
    saving: false,
    onEditingChange: change,
    onValueCommit: change,
    children: null,
  };
  const ownerWithDefaultEditing = {
    value: '',
    editing: true,
    defaultEditing: true,
    saving: false,
    onEditingChange: change,
    onValueCommit: change,
    children: null,
  };
  const controlledAndUncontrolled = {
    value: '',
    editing: true,
    defaultEditing: true,
    onEditingChange: change,
    onValueCommit: commit,
    children: null,
  };
  const controlledWithoutChange = {
    value: '',
    editing: true,
    onValueCommit: commit,
    children: null,
  };
  const saveReturnsNothing = {
    value: '',
    defaultEditing: true,
    onValueCommit: change,
    children: null,
  };
  const refused: unknown[] = [
    // @ts-expect-error the Input needs aria-label or aria-labelledby
    unlabelled satisfies InputProps,
    // @ts-expect-error owner mode needs editing beside saving
    savingWithoutEditing satisfies RootProps,
    // @ts-expect-error owner mode takes no defaultEditing
    ownerWithDefaultEditing satisfies RootProps,
    // @ts-expect-error promise mode is controlled or uncontrolled, not both
    controlledAndUncontrolled satisfies RootProps,
    // @ts-expect-error a controlled promise mode needs onEditingChange to close
    controlledWithoutChange satisfies RootProps,
    // @ts-expect-error promise mode needs a save that returns a promise
    saveReturnsNothing satisfies RootProps,
  ];

  assert.equal(accepted.length, 4);
  assert.equal(refused.length, 6);
});
