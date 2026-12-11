---
license: MIT
name: collect-user-input
description: Build forms, validate data, and react to user input in Blazor. USE FOR adding forms, search boxes, filter panels, inline editing, data-entry UI, file uploads, validation (annotations or custom), handling form submissions, and binding input controls. Covers EditForm, built-in input components, DataAnnotationsValidator, custom validation, SSR form patterns (SupplyParameterFromForm, FormName, AntiforgeryToken, Enhance), and @bind for simple interactive controls. Owns any EditForm, validation, or field-error request even when it is phrased as building a component. DO NOT USE for display-only or reusable non-form components with no editable fields (see author-component), components where typing drives debounced or cancellable async work such as live search that abandons in-flight requests (see author-component), project scaffolding (see create-blazor-project), or prerendering issues (see support-prerendering).
---

# Collect User Input

## Step 1 — Read the Project's AGENTS.md

Check `AGENTS.md` for **Interactivity Mode** and **Interactivity Scope**. This determines which form patterns apply:

| Mode | Form mechanism |
|------|---------------|
| None (Static SSR) | `EditForm` with `FormName` + `[SupplyParameterFromForm]`. No `@bind`, no `@onchange`. |
| Server | `EditForm` with `@bind-Value`. Full interactivity — real-time validation, dynamic UI. |
| WebAssembly | Same as Server, but validators needing server data must call APIs. |
| Auto | Same as WebAssembly — code must work in both browser and server. |

| Scope | Impact |
|-------|--------|
| Global | All forms are interactive. `FormName` only needed when explicitly opting a page to static SSR. |
| Per-page | Forms in static pages use `FormName` + `[SupplyParameterFromForm]`. Forms in `@rendermode` pages use `@bind-Value`. |

If `AGENTS.md` is missing or silent, infer both from the project. `AddInteractive*Components()` and `AddInteractive*RenderMode()` in `Program.cs` only **enable** modes; they apply none. Pages use the render mode of the component that hosts the `Router`. The scope is Global when that component gets a mode — usually `<Routes @rendermode="InteractiveServer" />` in `App.razor`, sometimes through a render-mode variable. If no mode reaches the routed page (for example, a bare `<Routes />` and no `@rendermode` on the page), the page renders as static SSR. A page that needs interactivity (`@bind`, event handlers, `InputFile`) then needs its own `@rendermode`, with a mode that `Program.cs` enables. `InteractiveWebAssembly` and `InteractiveAuto` pages belong in the `.Client` project.

## EditForm Setup

`EditForm` requires **either** `Model` or `EditContext` — never both.

### Model-based (default)

```razor
<EditForm Model="Employee" OnValidSubmit="HandleSubmit" FormName="employee">
    <DataAnnotationsValidator />
    <ValidationSummary />

    <label>
        Name: <InputText @bind-Value="Employee!.Name" />
        <ValidationMessage For="() => Employee!.Name" />
    </label>

    <button type="submit">Save</button>
</EditForm>

@code {
    [SupplyParameterFromForm]
    private EmployeeModel? Employee { get; set; }

    protected override void OnInitialized() => Employee ??= new();

    private async Task HandleSubmit()
    {
        // Save Employee
    }
}
```

This single pattern works in **both** SSR and interactive modes:
- In SSR: `FormName` identifies the form, `[SupplyParameterFromForm]` binds POST data, `??=` initializes on GET.
- In interactive: `@bind-Value` provides two-way binding, `[SupplyParameterFromForm]` is ignored, `FormName` is harmless.

### EditContext-based (advanced)

Use when you need programmatic field tracking, dynamic validation rules, or manual `EditContext.Validate()` calls:

```csharp
private EditContext? editContext;
private EmployeeModel model = new();

protected override void OnInitialized()
{
    editContext = new EditContext(model);
}
```

```razor
<EditForm EditContext="editContext" OnValidSubmit="HandleSubmit" FormName="employee">
```

## Submit Handlers

| Handler | Fires when | Use when |
|---------|-----------|----------|
| `OnValidSubmit` | Validation passes | Standard forms with `DataAnnotationsValidator` |
| `OnInvalidSubmit` | Validation fails | Need custom handling for invalid state |
| `OnSubmit` | Always — validation is manual | Using `EditContext.Validate()` yourself |

`OnSubmit` cannot combine with `OnValidSubmit`/`OnInvalidSubmit`.

## Built-in Input Components

| Component | Binds to | Notes |
|-----------|----------|-------|
| `InputText` | `string` | Renders `<input type="text">` |
| `InputTextArea` | `string` | Renders `<textarea>` |
| `InputNumber<T>` | `int`, `double`, `decimal` | Renders `<input type="number">` |
| `InputDate<T>` | `DateTime`, `DateOnly`, `DateTimeOffset` | Renders `<input type="date">` |
| `InputCheckbox` | `bool` | Renders `<input type="checkbox">` |
| `InputSelect<T>` | `string`, enums, numeric types | Renders `<select>` |
| `InputRadioGroup<T>` | `string`, enums, numeric types | Wraps `InputRadio<T>` children |
| `InputFile` | `IBrowserFile` | File upload — interactive modes only |

All input components use `@bind-Value` for binding. Always wrap text in a `<label>` or use `id`/`for` attributes for accessibility.

### InputSelect with enum values

```razor
<InputSelect @bind-Value="Model!.Status">
    <option value="">-- Select --</option>
    @foreach (var value in Enum.GetValues<OrderStatus>())
    {
        <option value="@value">@value</option>
    }
</InputSelect>
```

### InputRadioGroup

```razor
<InputRadioGroup @bind-Value="Model!.Priority">
    @foreach (var p in Enum.GetValues<Priority>())
    {
        <label>
            <InputRadio Value="p" /> @p
        </label>
    }
</InputRadioGroup>
```

## Validation

### Data annotations

Define validation rules on the model:

```csharp
public class EmployeeModel
{
    [Required, StringLength(100)]
    public string? Name { get; set; }

    [Required, EmailAddress]
    public string? Email { get; set; }

    [Range(18, 99)]
    public int Age { get; set; }

    [Required]
    public string? Department { get; set; }
}
```

Add `<DataAnnotationsValidator />` inside `EditForm` — without it, annotation attributes are silently ignored.

Display errors with:
- `<ValidationSummary />` — all errors in a list
- `<ValidationMessage For="() => Model!.FieldName" />` — per-field inline errors

### Custom validator component

For server-round-trip validation (uniqueness checks, business rules):

Every path that changes the message store must call `NotifyValidationStateChanged()`, or `ValidationMessage`/`ValidationSummary` can keep showing a stale server error after the user edits the field. Do not rely on another validator to refresh the display for you. In `Dispose`, unsubscribe and clear your messages so they cannot block a form that outlives the validator.

```csharp
public class CustomValidator : ComponentBase, IDisposable
{
    [CascadingParameter]
    private EditContext? EditContext { get; set; }

    private ValidationMessageStore? messageStore;

    protected override void OnInitialized()
    {
        messageStore = new ValidationMessageStore(EditContext!);
        EditContext!.OnValidationRequested += OnValidationRequested;
        EditContext!.OnFieldChanged += OnFieldChanged;
    }

    private void OnValidationRequested(object? sender, ValidationRequestedEventArgs e)
    {
        messageStore!.Clear();
        EditContext!.NotifyValidationStateChanged();
    }

    private void OnFieldChanged(object? sender, FieldChangedEventArgs e)
    {
        messageStore!.Clear(e.FieldIdentifier);
        EditContext!.NotifyValidationStateChanged();
    }

    public void DisplayErrors(Dictionary<string, List<string>> errors)
    {
        if (messageStore is null) return; // disposed; a late server response must not re-add errors
        foreach (var (field, messages) in errors)
        {
            foreach (var message in messages)
            {
                messageStore.Add(EditContext!.Field(field), message);
            }
        }
        EditContext!.NotifyValidationStateChanged();
    }

    public void ClearErrors()
    {
        messageStore?.Clear();
        EditContext?.NotifyValidationStateChanged();
    }

    public void Dispose()
    {
        if (EditContext is null) return;
        EditContext.OnValidationRequested -= OnValidationRequested;
        EditContext.OnFieldChanged -= OnFieldChanged;
        messageStore?.Clear();
        messageStore = null;
        EditContext.NotifyValidationStateChanged();
    }
}
```

Usage in a form:

```razor
<EditForm Model="Model" OnValidSubmit="HandleSubmit" FormName="register">
    <DataAnnotationsValidator />
    <CustomValidator @ref="customValidator" />
    <ValidationSummary />
    @* inputs *@
</EditForm>

@code {
    private CustomValidator? customValidator;

    private async Task HandleSubmit()
    {
        var validator = customValidator!; // capture before await; @ref can point to a new instance afterward
        var errors = await RegistrationService.ValidateAsync(Model!);
        if (errors.Count > 0)
        {
            validator.DisplayErrors(errors);
            return;
        }
        // proceed
    }
}
```

## React to Input Changes (Interactive Only)

### @bind:after

Run logic after a bound value changes:

```razor
<InputText @bind-Value="Model!.ZipCode" @bind:after="OnZipCodeChanged" />

@code {
    private async Task OnZipCodeChanged()
    {
        // Fetch city/state based on new zip code
        var location = await LocationService.LookupAsync(Model!.ZipCode);
        Model.City = location?.City;
        Model.State = location?.State;
    }
}
```

### @oninput for real-time filtering

```razor
<input type="text" @oninput="OnSearchInput" placeholder="Search..." />

@code {
    private string searchTerm = "";
    private List<Item> filteredItems = new();

    private void OnSearchInput(ChangeEventArgs e)
    {
        searchTerm = e.Value?.ToString() ?? "";
        filteredItems = allItems.Where(i =>
            i.Name.Contains(searchTerm, StringComparison.OrdinalIgnoreCase)).ToList();
    }
}
```

## SSR-Specific Patterns

These apply when the form renders in Static SSR (mode = None, or per-page without `@rendermode`).

### SupplyParameterFromForm

Binds POST data to a property on form submission:

```csharp
[SupplyParameterFromForm]
private ContactModel? Contact { get; set; }

protected override void OnInitialized() => Contact ??= new();
```

**Critical:** The `??=` in `OnInitialized` is required. On GET the property is null — `??=` creates the model. On POST the framework populates it — `??=` preserves the posted values.

### FormName — multiple forms on one page

Each form needs a unique `FormName`:

```razor
<EditForm Model="Search" OnSubmit="DoSearch" FormName="search">...</EditForm>
<EditForm Model="Contact" OnValidSubmit="SaveContact" FormName="contact">...</EditForm>
```

Match `[SupplyParameterFromForm]` to its form:

```csharp
[SupplyParameterFromForm(FormName = "search")]
private SearchModel? Search { get; set; }

[SupplyParameterFromForm(FormName = "contact")]
private ContactModel? Contact { get; set; }
```

### Enhanced navigation for forms

Add `Enhance` for SPA-like form submissions without full page reload:

```razor
<EditForm Model="Model" OnValidSubmit="Save" FormName="quick" Enhance>
```

Enhanced forms submit via `fetch`, patch the DOM, and preserve scroll position. The page stays interactive-feeling even in SSR.

### Plain HTML forms

When using raw `<form>` instead of `EditForm` in SSR, add the antiforgery token manually:

```razor
<form method="post" @onsubmit="Submit" @formname="raw-form">
    <AntiforgeryToken />
    <input name="Model.Name" value="@Model?.Name" />
    <button type="submit">Send</button>
</form>
```

`EditForm` includes the antiforgery token automatically.

### Antiforgery / CSRF for SSR posts — check `Program.cs` and the target framework

| Target | Template default | What to do |
|--------|------------------|------------|
| `net8.0`–`net10.0` | `app.UseAntiforgery()` is present | Keep it. It is required for SSR form posts. If it is missing, add it after `UseRouting`/`UseAuthentication`/`UseAuthorization` and before endpoint mapping. |
| `net11.0`+ | `app.UseAntiforgery()` is **not** in the template | SSR posts are protected by automatic header-based CSRF middleware. Add `UseAntiforgery()` only when you need token-based validation; never set `DisableCsrfProtection` without another defense. |

`<AntiforgeryToken />` matters only when the app calls `UseAntiforgery()`. Antiforgery endpoint metadata applies to both protections: on `net11.0`+, `[RequireAntiforgeryToken(required: false)]` also opts the page out of the automatic CSRF check, so never use it on cookie-authenticated pages. In your final summary, state which CSRF protection the form relies on.

## File Upload

`InputFile` works in **interactive modes only** — not in Static SSR. If no mode reaches the upload page from the router host, the page needs its own `@rendermode`; without one the page renders static and `OnChange` never runs.

- `OpenReadStream` defaults to a **500 KB** maximum and throws above `maxAllowedSize`. Always pass your real limit.
- `IBrowserFile.Size`, `Name`, and `ContentType` are client-supplied. Use them for friendly early messages, but rely on `maxAllowedSize` for enforcement and never use `Name` as a storage path. An extension check does not prove the file type: where the type matters, check the file signature (the first bytes, for example `%PDF-`) where the stream is consumed.
- Stream to the destination (`CopyToAsync` to a `FileStream`, blob client, or service). Don't buffer the whole file in a `MemoryStream` or byte array.
- Guard the upload handler against re-entry, catch service and stream failures, and keep the selection so the user can retry.

```razor
@* Per-page scope: use a mode the project enables. *@
@rendermode InteractiveServer

<InputFile OnChange="OnFileSelected" accept=".pdf" disabled="@isUploading" />
@if (selectedFile is not null)
{
    <p>@selectedFile.Name (@(selectedFile.Size / 1024) KB)</p>
}
@if (error is not null)
{
    <p class="text-danger" role="alert">@error</p>
}
<button @onclick="UploadAsync" disabled="@(isUploading || selectedFile is null)">
    @(isUploading ? "Uploading..." : "Upload")
</button>

@code {
    private const long MaxFileSize = 5 * 1024 * 1024;
    private IBrowserFile? selectedFile;
    private bool isUploading;
    private string? error;

    private void OnFileSelected(InputFileChangeEventArgs e)
    {
        error = null;
        selectedFile = null;
        if (e.FileCount == 0) return; // selection cleared; e.File throws when no file is supplied
        var file = e.File;
        if (!file.Name.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) // friendly check only; verify the signature where the stream is read
            error = "Select a PDF file.";
        else if (file.Size > MaxFileSize)
            error = "The file must be 5 MB or smaller.";
        else
            selectedFile = file;
    }

    private async Task UploadAsync()
    {
        if (isUploading || selectedFile is null) return; // re-entry guard, not only the disabled button
        isUploading = true;
        error = null;
        try
        {
            await using var stream = selectedFile.OpenReadStream(MaxFileSize);
            await DocumentService.SaveAsync(stream, selectedFile.Name, CancellationToken.None);
        }
        catch (IOException)
        {
            error = "The file is larger than 5 MB or could not be read. Select it again.";
        }
        catch (Exception)
        {
            error = "Upload failed. Try again.";
        }
        finally
        {
            isUploading = false;
        }
    }
}
```

On Blazor Server, file bytes stream over the circuit in messages within the SignalR limit, but the first message lists all selected files and can exceed that limit when many files are selected. On WebAssembly, large uploads can fail unless the app uses request streaming, which needs a Chromium-based browser, HTTP/2, and HTTPS. Both obey `maxAllowedSize`.

For multiple files:

```razor
<InputFile OnChange="OnFilesSelected" multiple />

@code {
    private const int MaxFiles = 10;

    private async Task OnFilesSelected(InputFileChangeEventArgs e)
    {
        if (e.FileCount > MaxFiles) return; // show "Select up to 10 files." — GetMultipleFiles throws above the limit
        foreach (var file in e.GetMultipleFiles(maximumFileCount: MaxFiles))
        {
            try
            {
                await using var stream = file.OpenReadStream(maxAllowedSize: 10 * 1024 * 1024);
                // Process each file
            }
            catch (IOException)
            {
                // Too large or unreadable: report this file; an unhandled exception ends a Server circuit
            }
        }
    }
}
```

## Prevent Double Submission

In interactive render modes, a disabled button alone is not enough: a second click can be dispatched before the re-render that disables it. Guard the handler, report failures, and keep the model so the user can retry. In static SSR, each POST creates a new component instance, so this flag cannot stop a repeat post; deduplicate on the server (for example, with an idempotency key).

```razor
@if (submitError is not null)
{
    <p class="text-danger" role="alert">@submitError</p>
}
<button type="submit" disabled="@isSubmitting">
    @(isSubmitting ? "Saving..." : "Save")
</button>

@code {
    private bool isSubmitting;
    private string? submitError;

    private async Task HandleSubmit()
    {
        if (isSubmitting) return;
        isSubmitting = true;
        submitError = null;
        try
        {
            await SaveService.SaveAsync(Model!);
        }
        catch (Exception)
        {
            submitError = "Saving failed. Your entries are kept — try again.";
        }
        finally
        {
            isSubmitting = false;
        }
    }
}
```

For operations that must not run twice (orders, payments), also send an idempotency key the service can deduplicate on.

## Edit a Copy of a Parameter (Inline Editing)

Never bind inputs to a `[Parameter]` object owned by the parent. Copy it into a private working model on Edit, validate the copy, and raise an `EventCallback` with the copy on Save. Use `OnParametersSet` to drop a stale draft when the parent supplies a different record during editing. Compare a stable key, not the object reference, so a parent re-render or reload of the same record keeps the user's edits:

```csharp
private InventoryItem? working;        // null = read-only mode
private int? editingId;               // use the item's key type

protected override void OnParametersSet()
{
    if (working is not null && Item.Id != editingId)
        (working, editingId) = (null, null); // parent switched to another record; discard the stale draft
}

private void BeginEdit()
{
    editingId = Item.Id;
    working = new InventoryItem { Id = Item.Id, Name = Item.Name, Quantity = Item.Quantity };
}
```

Guard Save against re-entry the same way as submit (above).

## Custom Validation CSS

Replace the default `valid`/`invalid` CSS classes:

```csharp
public class BootstrapFieldCssClassProvider : FieldCssClassProvider
{
    public override string GetFieldCssClass(EditContext editContext, in FieldIdentifier fieldIdentifier)
    {
        var isValid = !editContext.GetValidationMessages(fieldIdentifier).Any();
        return editContext.IsModified(fieldIdentifier)
            ? (isValid ? "is-valid" : "is-invalid")
            : "";
    }
}
```

Apply to the form:

```csharp
protected override void OnInitialized()
{
    editContext = new EditContext(model);
    editContext.SetFieldCssClassProvider(new BootstrapFieldCssClassProvider());
}
```

## Don'ts

- Don't use `@bind` or `@oninput` in Static SSR forms — they require interactivity. Use `[SupplyParameterFromForm]` and `FormName`.
- Don't forget `Model ??= new()` in `OnInitialized` — the model is null on GET, populated on POST.
- Don't use `OnSubmit` together with `OnValidSubmit`/`OnInvalidSubmit` — they're mutually exclusive.
- Don't omit `<DataAnnotationsValidator />` — validation attributes are silently ignored without it.
- Don't omit `FormName` in static SSR, even for a single form — the POST is rejected with HTTP 400. Names must be unique within a `FormMappingScope`; an ambiguous name throws.
- Don't use `InputFile` in Static SSR — it requires an interactive render mode.
- Don't use both `Model` and `EditContext` on an `EditForm` — pick one.
- Don't forget `<AntiforgeryToken />` in plain `<form>` elements when the app calls `app.UseAntiforgery()` — the server rejects the POST without it.
- Don't remove `app.UseAntiforgery()` from a `net8.0`–`net10.0` app, and don't add it to a `net11.0`+ app without a reason — check the target framework first.
- Don't clear a `ValidationMessageStore` without calling `EditContext.NotifyValidationStateChanged()`.
- Don't rely on a disabled button alone to prevent duplicate submissions — return early from the handler while a save is running.
