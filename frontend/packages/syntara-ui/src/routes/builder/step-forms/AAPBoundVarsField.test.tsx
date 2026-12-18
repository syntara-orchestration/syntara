import { zodResolver } from '@hookform/resolvers/zod'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm, useFormContext } from 'react-hook-form'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { credentialsClient } from '../../../client'

import { AAPBoundVarsField } from './AAPBoundVarsField'
import { aapJobTemplateSchema, type AAPJobTemplateFormData } from './aapJobTemplateSchema'

vi.mock('../../../client', () => ({
  credentialsClient: {
    useQuery: vi.fn(),
  },
}))

vi.mock('../components/CredentialSelector', () => ({
  CredentialSelector: ({
    value,
    onChange,
    isDisabled,
  }: {
    value?: string
    onChange: (id: string | undefined) => void
    isDisabled?: boolean
  }) => (
    <div data-testid="credential-selector" data-value={value ?? ''}>
      <button onClick={() => onChange('cred-1')} disabled={isDisabled}>
        Pick Secret One
      </button>
      <button onClick={() => onChange('cred-2')} disabled={isDisabled}>
        Pick Secret Two
      </button>
    </div>
  ),
}))

function TestWrapper({
  children,
  defaultValues,
}: {
  children: React.ReactNode
  defaultValues?: Partial<AAPJobTemplateFormData>
}) {
  const methods = useForm<AAPJobTemplateFormData>({
    resolver: zodResolver(aapJobTemplateSchema, undefined, { mode: 'sync' }),
    mode: 'onChange',
    reValidateMode: 'onChange',
    defaultValues: {
      name: '',
      organization_name: '',
      job_template_name: '',
      extra_vars: '',
      extra_var_credentials: [],
      ...defaultValues,
    },
  })
  return <FormProvider {...methods}>{children}</FormProvider>
}

/** Stands in for the extra-variables editor, which lives in another component. */
function ExtraVarsSetter({ value }: { value: string }) {
  const { setValue } = useFormContext<AAPJobTemplateFormData>()
  return (
    <button type="button" onClick={() => setValue('extra_vars', value, { shouldDirty: true })}>
      {`Set extra vars ${value}`}
    </button>
  )
}

function mockSecretValueType() {
  vi.mocked(credentialsClient.useQuery).mockReturnValue({
    data: { resources: [{ id: 'type-1', name: 'Secret Value' }] },
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  })
}

const COLLISION = /must not also have a literal in extra_vars/i

describe('AAPBoundVarsField', () => {
  it('renders existing rows from form values', () => {
    vi.mocked(credentialsClient.useQuery).mockReturnValue({
      data: { resources: [{ id: 'type-1', name: 'Secret Value' }] },
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    })

    render(
      <TestWrapper
        defaultValues={{
          extra_var_credentials: [{ variable: 'var2', credentialId: 'cred-1' }],
        }}
      >
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )

    expect(screen.getByDisplayValue('var2')).toBeInTheDocument()
    expect(screen.getByTestId('credential-selector')).toHaveAttribute('data-value', 'cred-1')
  })

  it('adds a row and records the typed variable and picked credential', async () => {
    const user = userEvent.setup()
    vi.mocked(credentialsClient.useQuery).mockReturnValue({
      data: { resources: [{ id: 'type-1', name: 'Secret Value' }] },
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    })

    render(
      <TestWrapper>
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )

    await user.click(screen.getByRole('button', { name: /add bound variable/i }))
    await user.type(screen.getByLabelText(/bound variable name 1/i), 'var2')
    await user.click(screen.getByRole('button', { name: 'Pick Secret Two' }))

    expect(screen.getByDisplayValue('var2')).toBeInTheDocument()
    expect(screen.getByTestId('credential-selector')).toHaveAttribute('data-value', 'cred-2')
  })

  it('removes a row', async () => {
    const user = userEvent.setup()
    vi.mocked(credentialsClient.useQuery).mockReturnValue({
      data: { resources: [{ id: 'type-1', name: 'Secret Value' }] },
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    })

    render(
      <TestWrapper
        defaultValues={{
          extra_var_credentials: [{ variable: 'var2', credentialId: 'cred-1' }],
        }}
      >
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )

    await user.click(screen.getByRole('button', { name: /remove bound variable 1/i }))

    expect(screen.queryByDisplayValue('var2')).not.toBeInTheDocument()
  })

  it('disables editing in version view', async () => {
    const user = userEvent.setup()
    vi.mocked(credentialsClient.useQuery).mockReturnValue({
      data: { resources: [{ id: 'type-1', name: 'Secret Value' }] },
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    })

    render(
      <TestWrapper
        defaultValues={{
          extra_var_credentials: [{ variable: 'var2', credentialId: 'cred-1' }],
        }}
      >
        <AAPBoundVarsField isVersionView />
      </TestWrapper>
    )

    expect(screen.getByLabelText(/bound variable name 1/i)).toBeDisabled()
    expect(screen.getByRole('button', { name: /remove bound variable 1/i })).toBeDisabled()
    await user.hover(screen.getByRole('button', { name: /add bound variable/i })).catch(() => undefined)
    expect(screen.getByRole('button', { name: /add bound variable/i })).toBeDisabled()
  })
})

describe('AAPBoundVarsField validation wiring', () => {
  it('shows the collision error when a bound variable also has a literal in extra_vars', async () => {
    const user = userEvent.setup()
    vi.mocked(credentialsClient.useQuery).mockReturnValue({
      data: { resources: [{ id: 'type-1', name: 'Secret Value' }] },
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    })

    render(
      <TestWrapper
        defaultValues={{
          extra_vars: '{"var2": "literal-value"}',
          extra_var_credentials: [{ variable: '', credentialId: '' }],
        }}
      >
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )

    await user.type(screen.getByLabelText(/bound variable name 1/i), 'var2')
    await user.click(screen.getByRole('button', { name: 'Pick Secret One' }))

    expect(await screen.findByText(/must not also have a literal in extra_vars/i)).toBeInTheDocument()
  })

  it('links the row error to its variable input for screen readers', async () => {
    const user = userEvent.setup()
    vi.mocked(credentialsClient.useQuery).mockReturnValue({
      data: { resources: [{ id: 'type-1', name: 'Secret Value' }] },
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    })

    render(
      <TestWrapper
        defaultValues={{
          extra_vars: '{"var2": "literal-value"}',
          extra_var_credentials: [{ variable: '', credentialId: '' }],
        }}
      >
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )

    const input = screen.getByLabelText(/bound variable name 1/i)
    await user.type(input, 'var2')
    await user.click(screen.getByRole('button', { name: 'Pick Secret One' }))

    await screen.findByText(/must not also have a literal in extra_vars/i)
    expect(input).toHaveAccessibleDescription(/must not also have a literal in extra_vars/i)
  })

  it('shows the collision error when the literal is added after the binding', async () => {
    const user = userEvent.setup()
    mockSecretValueType()
    render(
      <TestWrapper defaultValues={{ extra_var_credentials: [{ variable: 'var2', credentialId: 'cred-1' }] }}>
        <ExtraVarsSetter value='{"var2": "literal-value"}' />
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )

    expect(screen.queryByText(COLLISION)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /set extra vars/i }))

    expect(await screen.findByText(COLLISION)).toBeInTheDocument()
  })

  it('clears the collision error once the literal is removed from extra_vars', async () => {
    const user = userEvent.setup()
    mockSecretValueType()
    render(
      <TestWrapper
        defaultValues={{
          extra_vars: '{"var2": "literal-value"}',
          extra_var_credentials: [{ variable: '', credentialId: '' }],
        }}
      >
        <ExtraVarsSetter value='{"other": 1}' />
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )
    await user.type(screen.getByLabelText(/bound variable name 1/i), 'var2')
    await user.click(screen.getByRole('button', { name: 'Pick Secret One' }))
    expect(await screen.findByText(COLLISION)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /set extra vars/i }))

    await waitFor(() => expect(screen.queryByText(COLLISION)).not.toBeInTheDocument())
  })

  it('clears the duplicate error when one of the duplicate rows is removed', async () => {
    const user = userEvent.setup()
    mockSecretValueType()
    render(
      <TestWrapper
        defaultValues={{
          extra_var_credentials: [
            { variable: 'var2', credentialId: 'cred-1' },
            { variable: '', credentialId: '' },
          ],
        }}
      >
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )
    await user.type(screen.getByLabelText(/bound variable name 2/i), 'var2')
    await user.click(screen.getAllByRole('button', { name: 'Pick Secret Two' })[1])
    expect(await screen.findByText(/bound more than once/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /remove bound variable 1/i }))

    await waitFor(() => expect(screen.queryByText(/bound more than once/i)).not.toBeInTheDocument())
  })
})

describe('AAPBoundVarsField accessibility', () => {
  const populated: Partial<AAPJobTemplateFormData> = {
    extra_var_credentials: [
      { variable: 'var2', credentialId: 'cred-1' },
      { variable: 'admin_password', credentialId: 'cred-2' },
    ],
  }

  it('has no accessibility violations with populated rows', async () => {
    mockSecretValueType()
    const { container } = render(
      <TestWrapper defaultValues={populated}>
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )

    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations in read-only version view', async () => {
    mockSecretValueType()
    const { container } = render(
      <TestWrapper defaultValues={populated}>
        <AAPBoundVarsField isVersionView />
      </TestWrapper>
    )

    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations while a row shows an error', async () => {
    const user = userEvent.setup()
    mockSecretValueType()
    const { container } = render(
      <TestWrapper
        defaultValues={{
          extra_vars: '{"var2": "literal-value"}',
          extra_var_credentials: [{ variable: '', credentialId: '' }],
        }}
      >
        <AAPBoundVarsField isVersionView={false} />
      </TestWrapper>
    )

    await user.type(screen.getByLabelText(/bound variable name 1/i), 'var2')
    await user.click(screen.getByRole('button', { name: 'Pick Secret One' }))
    await screen.findByText(COLLISION)

    expect(await axe(container)).toHaveNoViolations()
  })
})
