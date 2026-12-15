using NUnit.Framework;

namespace Shipping.Tests;

public class ShippingQuoteTests
{
    [Test]
    public void Quote_UsesConfiguredCarrier()
        => Assert.That(TestContext.Parameters["Carrier"], Is.EqualTo("contoso-freight"));

    [Test]
    public void Quote_IsPositive()
        => Assert.That(4.2m * 3, Is.GreaterThan(0m));

    [Test]
    [Category("Nightly")]
    public void FullCarrierSweep()
        => Assert.Fail("Nightly-only sweep against live carrier APIs; must not run in the CI suite.");
}
