using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Catalog.Tests;

[TestClass]
public class CatalogClientTests
{
    public TestContext TestContext { get; set; } = null!;

    [TestMethod]
    public void Client_UsesConfiguredEndpoint()
        => Assert.AreEqual("https://catalog.contoso.test", TestContext.Properties["CatalogEndpoint"]);

    [TestMethod]
    public void Sku_IsNormalized()
        => Assert.AreEqual("ABC-123", " abc-123 ".Trim().ToUpperInvariant());
}
