import graphene


class Weigh(graphene.Mutation):
    class Arguments:
        grams = graphene.Int(required=True)

    accepted = graphene.Boolean()

    @staticmethod
    def mutate(parent, info, grams):
        return Weigh(accepted=grams > 0)
