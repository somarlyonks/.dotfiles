// @ts-check

import configs from '@somarlyonks/eslint'

export default configs.concat([
    {
        rules: {
            '@typescript-eslint/no-explicit-any': ['off'],
            '@stylistic/jsx-one-expression-per-line': ['off'],
            '@stylistic/multiline-ternary': ['off'],
            'eslint-plugin-no-null/no-null': 'off',
        },
    },
])
